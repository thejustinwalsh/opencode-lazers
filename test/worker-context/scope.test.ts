import { expect, test } from "bun:test"
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { nativeHost } from "../../src/runner/native.ts"
import { fixture, drive, useRuntimeFixtureCleanup } from "../../src/runner/runtime.fixture.ts"
import type { WorkerInstruction } from "../../src/runner/host.ts"
import { workerScopeKey } from "../../src/runner/scope-narrowing/native-entry.ts"
import { TaskRuntime } from "../../src/runner/runtime.ts"

useRuntimeFixtureCleanup()

test("runtime places the exact packaged worker before its first scope delivery", async () => {
  const f = fixture({ delayed: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  const placed = new Set<string>()
  f.host.prepareWorkerAgent = async (input) => {
    expect(input.directory).toBe(f.store.attempts(f.receipt.planID)[0]!.workspace)
    expect(input.moveIfNeeded).toBe(true)
    placed.add(input.sessionID)
  }
  const update = f.host.updateInstruction
  f.host.updateInstruction = async (input) => {
    expect(placed.has(input.sessionID)).toBe(true)
    await update(input)
  }
  await f.runtime.command({ requestID: "run", planID: f.receipt.planID, action: "run" }, "owner")
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(f.receipt.planID)[0]!
  expect(f.events).toContain(`prompt:${attempt.message_id}`)
})

test("lost initial-entry acknowledgement survives restart without admitting an unscoped prompt", async () => {
  const f = fixture({ delayed: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  const update = f.host.updateInstruction
  let unavailable = true
  f.host.updateInstruction = async (input) => {
    await update(input)
    if (unavailable) throw new Error("Initial scope acknowledgement lost")
  }
  await f.runtime.command({ requestID: "run", planID: f.receipt.planID, action: "run" }, "owner")
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(f.receipt.planID)[0]!
  expect(attempt.state).toBe("preparing")
  expect(f.events.some((event) => event.startsWith("prompt:"))).toBe(false)
  expect(f.store.effects(attempt.plan_id).find((e) => e.kind === "scope-instruction")!.state).toBe(
    "uncertain",
  )
  await f.runtime.stop()
  f.store.atomic((db) => db.query("UPDATE runner_leases SET expires_at=0").run())
  unavailable = false
  const reopened = new TaskRuntime(f.store, f.host, "project", undefined, {
    autoResumeInterrupted: false,
  })
  try {
    await drive(reopened, 3)
    expect(
      f.store.attempts(attempt.plan_id).map((a) => [a.id, a.session_id, a.message_id]),
    ).toEqual([[attempt.id, attempt.session_id, attempt.message_id]])
    expect(f.events.filter((event) => event.startsWith("prompt:"))).toEqual([
      `prompt:${attempt.message_id}`,
    ])
    expect(f.events.filter((event) => event.startsWith("instruction:"))).toHaveLength(1)
  } finally {
    await reopened.stop()
  }
})

test("narrowing during initial delivery holds the old reservation and reaches the same worker before prompt", async () => {
  const f = fixture({ delayed: true, taskFiles: [{ name: "a", path: "a.txt", scope: ["**"] }] })
  const update = f.host.updateInstruction
  let narrowed = false
  f.host.updateInstruction = async (input) => {
    await update(input)
    if (narrowed) return
    narrowed = true
    await f.runtime.command(
      {
        requestID: "narrow-in-flight",
        planID: f.receipt.planID,
        action: "amend-scope",
        taskID: f.tasks[0]!.id,
        scopeReplacement: ["a.txt"],
        reason: "Narrow before first prompt",
      },
      "owner",
    )
    expect(f.store.effectiveReservationScope(f.tasks[0]!.id)).toContain("**")
    expect(f.events.some((event) => event.startsWith("prompt:"))).toBe(false)
  }
  const prompt = f.host.prompt
  f.host.prompt = async (input) => {
    expect([...f.instructions.get(input.sessionID)!.values()][0]).toContain(
      'Authorized cumulative write scope: ["a.txt"]',
    )
    await prompt(input)
  }
  await f.runtime.command({ requestID: "run", planID: f.receipt.planID, action: "run" }, "owner")
  await drive(f.runtime, 3)
  expect(f.store.attempts(f.receipt.planID)).toHaveLength(1)
  expect(f.store.effectiveReservationScope(f.tasks[0]!.id)).toEqual(["a.txt"])
})

test("preparation binds initial and resumed scope to the same owned key and shared effective model", async () => {
  const f = fixture({
    delayed: true,
    taskFiles: [{ name: "a", path: "a.txt", scope: ["**"] }],
    createScope: [{ path: "new/**", purpose: "new code" }],
    protectedScope: ["private/**"],
  })
  const { planID } = f.receipt
  const taskID = f.tasks[0]!.id
  const initial: WorkerInstruction[] = []
  const update = f.host.updateInstruction
  f.host.updateInstruction = async (input) => {
    initial.push(input)
    return update(input)
  }
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(planID)[0]!
  expect(initial).toHaveLength(1)
  expect(initial[0]).toMatchObject({
    sessionID: attempt.session_id,
    attemptID: attempt.id,
    directory: attempt.workspace,
    projectID: "project",
    key: workerScopeKey(attempt.id),
  })
  expect(initial[0]!.text).toContain('Protected patterns: ["private/**"]')
  expect(initial[0]!.text).toContain('"new/**"')
  await f.runtime.command(
    {
      requestID: "allow",
      planID,
      action: "amend-scope",
      taskID,
      scopeAdditions: ["private/reviewed.txt"],
      reason: "Reviewed exact exception",
    },
    "owner",
  )
  await drive(f.runtime, 2)
  expect([...f.instructions.get(attempt.session_id)!.values()][0]).toContain(
    'Exact protected-path exceptions: ["private/reviewed.txt"]',
  )
  await f.runtime.command(
    {
      requestID: "narrow",
      planID,
      action: "amend-scope",
      taskID,
      scopeReplacement: ["a.txt"],
      reason: "Only the current file",
    },
    "owner",
  )
  expect(f.store.effectiveReservationScope(taskID)).toContain("**")
  await drive(f.runtime, 2)
  const current = [...f.instructions.get(attempt.session_id)!.values()]
  expect(current).toHaveLength(1)
  expect(current[0]).toContain('Authorized cumulative write scope: ["a.txt"]')
  expect(current[0]).toContain("Exact protected-path exceptions: []")
  expect(f.store.effectiveReservationScope(taskID)).not.toContain("**")
  expect(f.store.attempts(planID).map((a) => a.id)).toEqual([attempt.id])
})

test("upgrade removes only exact legacy effect writes, and retries incomplete cleanup before confirmation", async () => {
  const f = fixture({ delayed: true })
  await f.runtime.command({ requestID: "run", planID: f.receipt.planID, action: "run" }, "owner")
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(f.receipt.planID)[0]!
  const base = {
    sessionID: attempt.session_id,
    attemptID: attempt.id,
    directory: attempt.workspace,
    projectID: "project",
    key: workerScopeKey(attempt.id),
    text: "CURRENT",
  }
  const entries = new Map<string, string>([
    [base.key, base.text],
    ["native-user", "keep"],
  ])
  for (const mismatch of [
    "none",
    "projectID",
    "sessionID",
    "directory",
    "attemptID",
    "text",
    "unrecorded",
  ]) {
    const key = `${base.key}-${mismatch}`
    entries.set(key, `legacy-${mismatch}`)
    if (mismatch === "unrecorded") continue
    const payload = { ...base, key, text: entries.get(key)! }
    if (mismatch !== "none") payload[mismatch as keyof typeof payload] = "foreign"
    f.store.atomic((db) =>
      db
        .query("INSERT INTO runner_effects VALUES(?,?,?,?,?,'completed',?,'{}',0)")
        .run(
          key,
          attempt.plan_id,
          attempt.task_id,
          attempt.id,
          "scope-instruction",
          JSON.stringify(payload),
        ),
    )
  }
  let removeWorks = false
  const context = {
    location: { project: { id: "project" } },
    session: {
      get: () =>
        Effect.succeed({
          id: attempt.session_id,
          projectID: "project",
          agent: "lazers-implementor",
          location: { directory: attempt.workspace },
          metadata: { lazersAttemptID: attempt.id },
          time: {},
        }),
      instructions: {
        entry: {
          list: () => Effect.succeed([...entries].map(([key, value]) => ({ key, value }))),
          put: () => Effect.die("Current entry already matches; do not put again"),
          remove: ({ key }: { key: string }) =>
            Effect.sync(() => {
              if (removeWorks) entries.delete(key)
            }),
        },
      },
    },
  } as unknown as Plugin.Context
  await expect(nativeHost(context, f.repository).updateInstruction(base)).rejects.toThrow(
    "no native readback",
  )
  expect(entries.has(`${base.key}-none`)).toBe(true)
  removeWorks = true
  await nativeHost(context, f.repository).updateInstruction(base)
  expect(entries.has(`${base.key}-none`)).toBe(false)
  expect(entries.size).toBe(8)
  expect(entries.get("native-user")).toBe("keep")
})
