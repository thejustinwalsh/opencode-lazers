import { expect, test } from "bun:test"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { NativeWorktreeCreationFailure } from "./startup-recovery.ts"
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

for (const blocked of [
  "busy",
  "pending input",
  "pending question",
  "archived",
  "foreign",
  "foreign workspace",
  "foreign agent",
  "foreign model",
] as const)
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
    else if (blocked === "foreign") worker.metadata = { lazersAttemptID: "another" }
    else if (blocked === "foreign workspace") worker.directory = "/foreign/workspace"
    else if (blocked === "foreign agent") worker.agent = "architect"
    else worker.model = { ...worker.model!, id: "foreign-model" }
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

const setupFailure = () =>
  new NativeWorktreeCreationFailure({
    schema: "lazers-native-worktree-failure/v2",
    api: "worktree.create",
    nativeTag: "AppProcessError",
    message: "Command failed (exit 1): bun install",
  })

/** OpenCode makes the worktree, runs the project's setup in it, and leaves it when setup fails. */
function setupFixture(state: { broken: boolean }) {
  const f = oneTask()
  const create = f.host.worktree
  let setups = 0
  f.host.worktree = async (input) => {
    const directory = await create(input)
    setups++
    if (state.broken) throw setupFailure()
    return directory
  }
  return { f, setups: () => setups }
}

test("a worktree whose setup failed is never used until its setup succeeds", async () => {
  const state = { broken: true }
  const { f, setups } = setupFixture(state)
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 3)
  const attempt = f.store.attempts(planID)[0]!
  expect(existsSync(attempt.workspace)).toBe(true)
  expect(f.store.plan(planID)!.reason).toContain("Command failed (exit 1): bun install")

  // Setup fails again for the request: still held, still no worker.
  await reconcile(f)
  await drive(f.runtime, 3)
  expect(setups()).toBe(2)
  expect(f.store.plan(planID)!.state).toBe("blocked")
  expect(f.events.filter((event) => /^(create|prompt):/.test(event))).toEqual([])

  state.broken = false
  await reconcile(f)
  await drive(f.runtime, 3)
  expect(setups()).toBe(3)
  expect(f.store.plan(planID)).toMatchObject({ state: "running", reason: null })
  expect(f.store.attempts(planID)[0]).toMatchObject({
    id: attempt.id,
    state: "running",
    workspace: attempt.workspace,
  })
})

test("a failed setup directory that holds changes is preserved and stays held", async () => {
  const state = { broken: true }
  const { f, setups } = setupFixture(state)
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(planID)[0]!
  const kept = join(attempt.workspace, "kept.txt")
  writeFileSync(kept, "mine")
  state.broken = false
  for (let n = 0; n < 2; n++) {
    await reconcile(f)
    await drive(f.runtime, 2)
    expect(setups()).toBe(1)
    expect(existsSync(kept)).toBe(true)
    expect(f.store.plan(planID)!.reason).toContain("holds changes; it was preserved")
  }
  expect(f.events.filter((event) => /^(create|prompt):/.test(event))).toEqual([])
})

test("a lost worktree response adopts the worktree Git has when OpenCode's list omits it", async () => {
  const f = oneTask()
  const planID = f.receipt.planID
  const create = f.host.worktree
  let creates = 0
  f.host.worktree = async (input) => {
    creates++
    await create(input)
    throw new Error("response lost")
  }
  f.host.worktrees = async () => []
  await runPlan(f)
  await drive(f.runtime, 4)
  const attempt = f.store.attempts(planID)[0]!
  expect(creates).toBe(1)
  expect(attempt.state).toBe("running")
  expect(f.store.plan(planID)).toMatchObject({ state: "running", reason: null })
  expect(f.events.filter((event) => event.startsWith("create:"))).toHaveLength(1)
})

test("a directory that is not a worktree on the reserved path is preserved, then retried once gone", async () => {
  const f = oneTask()
  const planID = f.receipt.planID
  const create = f.host.worktree
  let creates = 0
  f.host.worktree = async () => {
    creates++
    throw new Error("response lost")
  }
  await runPlan(f)
  await drive(f.runtime, 2)
  const workspace = f.store.attempts(planID)[0]!.workspace
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, "kept.txt"), "mine")
  f.host.worktree = async (input) => {
    creates++
    return create(input)
  }
  await reconcile(f)
  await drive(f.runtime, 2)
  expect(creates).toBe(1)
  expect(existsSync(join(workspace, "kept.txt"))).toBe(true)
  expect(f.store.plan(planID)!.reason).toContain("is not a worktree; it was preserved")
})

for (const kind of ["prompt", "session"] as const)
  test(`a restart between a ${kind}'s settlement and its hold's release continues the attempt`, async () => {
    const f = oneTask()
    const planID = f.receipt.planID
    const call = kind === "prompt" ? "prompt" : "create"
    const original = f.host[call] as (input: never) => Promise<unknown>
    ;(f.host as unknown as Record<string, unknown>)[call] = async (input: never) => {
      await original(input)
      throw new Error("response lost")
    }
    await runPlan(f)
    await f.runtime.tick()
    const attempt = f.store.attempts(planID)[0]!
    // The process ended after the settlement was recorded.
    f.store.atomic((db) =>
      db
        .query("UPDATE runner_effects SET state='completed' WHERE plan_id=? AND state='uncertain'")
        .run(planID),
    )
    expect(f.store.plan(planID)!.state).toBe("blocked")
    await drive(f.runtime, 3)
    expect(f.store.plan(planID)).toMatchObject({ state: "running", reason: null })
    expect(f.store.attempts(planID)).toHaveLength(1)
    expect(f.store.attempts(planID)[0]).toMatchObject({ id: attempt.id, state: "running" })
    expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(1)
  })
