import { expect, test } from "bun:test"
import { git } from "./artifacts.ts"
import {
  TaskRuntime,
  drive,
  fixture,
  runPlan,
  useRuntimeFixtureCleanup,
} from "./runtime.fixture.ts"

useRuntimeFixtureCleanup()

const oneTask = () => fixture({ delayed: true, taskFiles: [{ name: "a", path: "a.txt" }] })

const reconcile = (f: ReturnType<typeof fixture>, requestID = crypto.randomUUID()) =>
  f.runtime.command({ requestID, planID: f.receipt.planID, action: "reconcile" }, "owner")

const calls = { prompt: "prompt", create: "session", worktree: "worktree" } as const

for (const [call, kind] of Object.entries(calls) as [keyof typeof calls, string][])
  test(`reconcile runs a ${kind} the host refused again, in the same attempt`, async () => {
    const f = oneTask()
    const planID = f.receipt.planID
    const original = f.host[call] as (input: never) => Promise<unknown>
    const ids: unknown[] = []
    let down = true
    ;(f.host as unknown as Record<string, unknown>)[call] = async (input: {
      id?: string
      directory: string
    }) => {
      ids.push(input.id ?? input.directory)
      if (down) throw new Error(`${kind} refused`)
      return original(input as never)
    }
    await runPlan(f)
    await drive(f.runtime, 4)
    const held = f.store.plan(planID)!
    expect(held.state).toBe("blocked")
    expect(held.reason).toContain(`Recovery uncertain for ${kind}`)
    // Nothing is repeated, and no notice is added, until the Architect asks.
    expect(ids).toHaveLength(1)
    const attempt = f.store.attempts(planID)[0]!

    // Still refused: it is tried once for the request and held again.
    expect(await reconcile(f)).toMatchObject({ status: "reconciling" })
    await drive(f.runtime, 4)
    expect(ids).toHaveLength(2)
    expect(f.store.plan(planID)!.reason).toContain(`Recovery uncertain for ${kind}`)

    down = false
    await reconcile(f)
    await drive(f.runtime, 4)
    expect(new Set(ids).size).toBe(1)
    expect(f.store.plan(planID)).toMatchObject({ state: "running", reason: null })
    expect(f.store.attempts(planID)).toHaveLength(1)
    expect(f.store.attempts(planID)[0]).toMatchObject({
      id: attempt.id,
      state: "running",
      session_id: attempt.session_id,
      message_id: attempt.message_id,
      workspace: attempt.workspace,
    })
    expect(f.events.filter((event) => event.startsWith("create:"))).toHaveLength(1)
    expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(1)
  })

test("a dispatch interrupted by a reload continues without a command", async () => {
  for (const call of ["prompt", "create", "worktree"] as const) {
    const f = oneTask()
    const planID = f.receipt.planID
    const original = f.host[call] as (input: never) => Promise<unknown>
    ;(f.host as unknown as Record<string, unknown>)[call] = async () => {
      throw new Error("interrupted")
    }
    await runPlan(f)
    await f.runtime.tick()
    // The process ended inside the call: the effect is still intended and the plan never held.
    f.store.atomic((db) => {
      db.query(
        "UPDATE runner_effects SET state='intended',receipt=NULL WHERE plan_id=? AND state='uncertain'",
      ).run(planID)
      db.query("UPDATE runner_plans SET state='running',reason=NULL WHERE id=?").run(planID)
      db.query("UPDATE runner_leases SET expires_at=0").run()
    })
    ;(f.host as unknown as Record<string, unknown>)[call] = original
    await f.runtime.stop()
    const reopened = new TaskRuntime(f.store, f.host, "project", undefined, {
      autoResumeInterrupted: false,
    })
    try {
      await drive(reopened, 4)
      expect(f.store.plan(planID)).toMatchObject({ state: "running", reason: null })
      expect(f.store.attempts(planID).map((a) => a.state)).toEqual(["running"])
      expect(f.events.filter((event) => event.startsWith("create:"))).toHaveLength(1)
      expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(1)
    } finally {
      await reopened.stop()
    }
  }
})

for (const blocked of ["busy", "pending input", "pending question", "archived", "foreign"] as const)
  test(`reconcile sends nothing to a worker that is ${blocked}`, async () => {
    const f = oneTask()
    const planID = f.receipt.planID
    let sent = 0
    f.host.prompt = async () => {
      sent++
      throw new Error("response lost")
    }
    await runPlan(f)
    await drive(f.runtime, 2)
    const worker = f.sessions.get(f.store.attempts(planID)[0]!.session_id)!
    if (blocked === "busy") worker.busy = true
    else if (blocked === "pending input") worker.pendingInput = true
    else if (blocked === "pending question") worker.pendingForms = 1
    else if (blocked === "archived") worker.archived = true
    else worker.metadata = { lazersAttemptID: "another" }
    await reconcile(f)
    await drive(f.runtime, 3)
    expect(sent).toBe(1)
    expect(f.store.plan(planID)).toMatchObject({ state: "blocked" })
    expect(f.store.effects(planID).find((e) => e.kind === "prompt")!.state).toBe("uncertain")
  })

test("a worktree at another commit on the reserved path is never reused or replaced", async () => {
  const f = oneTask()
  const planID = f.receipt.planID
  let creates = 0
  f.host.worktree = async () => {
    creates++
    throw new Error("response lost")
  }
  await runPlan(f)
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(planID)[0]!
  git(f.root, ["worktree", "add", "--detach", attempt.workspace, attempt.base_commit])
  git(attempt.workspace, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "foreign work",
  ])
  const head = git(attempt.workspace, ["rev-parse", "HEAD"])
  await reconcile(f)
  await drive(f.runtime, 3)
  expect(creates).toBe(1)
  expect(git(attempt.workspace, ["rev-parse", "HEAD"])).toBe(head)
  expect(f.store.plan(planID)!.state).toBe("blocked")
})

test("a prompt whose worker session is gone fails the attempt, which retry replaces", async () => {
  const f = oneTask()
  const planID = f.receipt.planID
  const prompt = f.host.prompt
  f.host.prompt = async () => {
    throw new Error("session not found")
  }
  await runPlan(f)
  await drive(f.runtime, 2)
  const lost = f.store.attempts(planID)[0]!
  f.sessions.delete(lost.session_id)
  await reconcile(f)
  await drive(f.runtime, 2)
  expect(f.store.attempts(planID)[0]!.state).toBe("failed")
  expect(f.store.plan(planID)!.reason).toBe("Owned worker session definitively missing")
  f.host.prompt = prompt
  await f.runtime.command(
    {
      requestID: "retry",
      planID,
      action: "retry",
      taskID: lost.task_id,
      reason: "Start a fresh worker",
    },
    "owner",
  )
  await drive(f.runtime, 3)
  expect(f.store.attempts(planID).map((a) => a.state)).toEqual(["failed", "running"])
})
