import { expect, test } from "bun:test"
import { join } from "node:path"
import { gitAsync } from "../../src/runner/artifacts.ts"
import { PlanInput } from "../../src/runner/schema.ts"
import {
  TaskRuntime,
  fixture,
  registeredKey,
  drive,
  useRuntimeFixtureCleanup,
} from "../../src/runner/runtime.fixture.ts"

useRuntimeFixtureCleanup()

async function setup(options: Parameters<typeof fixture>[0] = {}) {
  const f = fixture({
    shared: true,
    startOnly: true,
    delayed: true,
    fallowReview: "off",
    ...options,
  })
  const target = { kind: "project" as const, key: await registeredKey(f), directory: f.root }
  return { f, target, input: { target, taskID: f.tasks[0]!.id, revision: 1 as const } }
}

for (const absent of [false, true]) {
  test(`operator Start admits without borrowing an ${absent ? "absent" : "archived"} origin session`, async () => {
    const { f, input } = await setup()
    if (absent) f.sessions.delete("owner")
    else f.sessions.get("owner")!.archived = true
    const first = await f.runtime.startTaskOperator(input)
    expect(first.status).toBe("started")
    if (first.status === "source_required") throw new Error(first.reason)
    const plan = f.store.plan(first.planID)!
    expect(PlanInput.parse(JSON.parse(plan.body)).home).toMatchObject({
      directory: f.root,
      branch: "main",
      sourceHead: f.base,
      origin: "operator",
    })
    expect(plan.owner).not.toBe("owner")
    expect(f.store.attempts(plan.id)).toHaveLength(1)
    const replay = await f.runtime.startTaskOperator(input)
    expect(replay).toMatchObject({ status: "existing", planID: plan.id })
    expect(f.store.attempts(plan.id)).toHaveLength(1)
  })
}

test("recorded checkout wins over a moved live creator; unknown origin offers choices without work", async () => {
  const { f, input } = await setup()
  const unrelated = join(f.root, "unrelated")
  f.sessions.get("owner")!.directory = unrelated
  const first = await f.runtime.startTaskOperator(input)
  if (first.status === "source_required") throw new Error(first.reason)
  expect(PlanInput.parse(JSON.parse(f.store.plan(first.planID)!.body)).home?.directory).toBe(f.root)

  const missing = f.repository.insert({
    ...f.tasks[1]!,
    id: crypto.randomUUID(),
    provenance: { ...f.tasks[1]!.provenance, workspaceDirectory: join(f.root, "missing") },
  })
  const chooser = await f.runtime.startTaskOperator({ ...input, taskID: missing.id })
  const currentHead = await gitAsync(f.root, ["rev-parse", "HEAD"])
  expect(chooser).toMatchObject({
    status: "source_required",
    choices: [
      { kind: "root", directory: f.root, branch: "main", head: currentHead },
      { kind: "branch", directory: f.root, branch: "main", head: currentHead },
    ],
  })
  // Cancelling the chooser is deliberately no write: no source confirmation, no execution.
  expect(f.store.execution(missing.id)).toBeUndefined()
})

test("operator Start rejects foreign project keys, sibling checkout routing and stale choices", async () => {
  const { f, input, target } = await setup()
  await expect(
    f.runtime.startTaskOperator({
      ...input,
      target: { ...target, key: "foreign" },
    }),
  ).rejects.toThrow("another registered project")
  await expect(
    f.runtime.startTaskOperator({
      ...input,
      target: { ...target, directory: join(f.root, "sibling") },
    }),
  ).rejects.toThrow("another checkout")
  await expect(
    f.runtime.startTaskOperator({
      ...input,
      source: { kind: "root", directory: f.root, branch: "wrong", head: f.base },
    }),
  ).rejects.toThrow("selected source changed")
  expect(f.store.execution(input.taskID)).toBeUndefined()
})

test("cancellation before serialized operator admission creates nothing", async () => {
  const { f, input } = await setup()
  const controller = new AbortController()
  controller.abort()
  await expect(f.runtime.startTaskOperator(input, controller.signal)).rejects.toThrow()
  expect(f.store.execution(input.taskID)).toBeUndefined()
})

test("explicit root Start refuses a checkout that advances during Fallow, without saving a plan", async () => {
  const { f, input } = await setup()
  const fallowGate = f.runtime.fallowGate.bind(f.runtime)
  f.runtime.fallowGate = async () => {
    const result = await fallowGate()
    await gitAsync(f.root, ["commit", "--allow-empty", "-m", "Advance during Fallow"])
    return result
  }
  await expect(
    f.runtime.startTaskOperator({
      ...input,
      source: { kind: "root", directory: f.root, branch: "main", head: f.base },
    }),
  ).rejects.toThrow("selected source changed")
  expect(f.store.execution(input.taskID)).toBeUndefined()
})

test("a persisted explicit root Start holds before admitting a worker on an advanced checkout", async () => {
  const { f, input } = await setup()
  const runtime = new TaskRuntime(f.store, f.host, "project", undefined, {
    fallowReview: "off",
    requestTick: async () => {},
  })
  try {
    const result = await runtime.startTaskOperator({
      ...input,
      source: { kind: "root", directory: f.root, branch: "main", head: f.base },
    })
    if (result.status === "source_required") throw new Error(result.reason)
    expect(result.status).toBe("started")
    expect(f.store.attempts(result.planID)).toHaveLength(0)

    await gitAsync(f.root, ["commit", "--allow-empty", "-m", "Advance after plan persistence"])
    const advanced = await gitAsync(f.root, ["rev-parse", "HEAD"])
    await drive(runtime, 2)

    expect(f.store.plan(result.planID)).toMatchObject({
      state: "blocked",
      reason: expect.stringContaining("confirmed Start baseline"),
    })
    expect(f.store.attempts(result.planID)).toHaveLength(0)
    expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(0)
    expect(await gitAsync(f.root, ["rev-parse", "HEAD"])).toBe(advanced)
  } finally {
    await runtime.stop()
  }
})

test("an unchanged explicit root starts at the confirmed commit in the shared checkout", async () => {
  const { f, input } = await setup()
  const result = await f.runtime.startTaskOperator({
    ...input,
    source: { kind: "root", directory: f.root, branch: "main", head: f.base },
  })
  if (result.status === "source_required") throw new Error(result.reason)
  expect(f.store.attempts(result.planID)).toMatchObject([
    { workspace: f.root, base_commit: f.base },
  ])
})

test("explicit new branch keeps its target home and recovers lost native creation ACK once", async () => {
  const { f, input } = await setup({ loseWorktreeResponse: true })
  let creates = 0
  const worktree = f.host.worktree
  f.host.worktree = async (request) => {
    creates++
    return worktree(request)
  }
  const first = await f.runtime.startTaskOperator({
    ...input,
    source: { kind: "branch", directory: f.root, branch: "main", head: f.base },
  })
  if (first.status === "source_required") throw new Error(first.reason)
  await drive(f.runtime, 4)
  const plan = f.store.plan(first.planID)!
  const saved = PlanInput.parse(JSON.parse(plan.body))
  expect(saved.workspaceMode).toBe("isolated")
  expect(saved.home?.branch).toBe("main")
  expect(saved.startBranch).toBe(`lazers/task-${input.taskID}`)
  const attempts = f.store.attempts(plan.id)
  expect(attempts).toHaveLength(1)
  expect(creates).toBe(1)
  expect(await gitAsync(attempts[0]!.workspace, ["branch", "--show-current"])).toBe(
    `${saved.startBranch}-${attempts[0]!.id}`,
  )
  expect(await gitAsync(f.root, ["branch", "--show-current"])).toBe("main")
  const replay = await f.runtime.startTaskOperator(input)
  expect(replay).toMatchObject({ status: "existing", planID: plan.id })
  expect(creates).toBe(1)
  expect(f.store.attempts(plan.id)).toHaveLength(1)
})

test("recorded feature worktree is validated by root, repository and commit, not historical branch", async () => {
  const { f, input } = await setup()
  const feature = `${f.root}-feature`
  await gitAsync(f.root, [
    "worktree",
    "add",
    "-b",
    `feature-${crypto.randomUUID()}`,
    feature,
    f.base,
  ])
  try {
    const task = f.repository.insert({
      ...f.tasks[1]!,
      id: crypto.randomUUID(),
      provenance: { ...f.tasks[1]!.provenance, workspaceDirectory: feature, sessionID: "gone" },
    })
    await gitAsync(feature, ["switch", "-c", "renamed-feature"])
    // Suppress dispatch only; admission and native Architect-owner recovery remain the real runtime.
    const runtime = new TaskRuntime(f.store, f.host, "project", undefined, {
      fallowReview: "off",
      requestTick: async () => {},
    })
    try {
      const result = await runtime.startTaskOperator({ ...input, taskID: task.id })
      if (result.status === "source_required") throw new Error(result.reason)
      const saved = PlanInput.parse(JSON.parse(f.store.plan(result.planID)!.body))
      expect(saved.home?.directory).toBe(feature)
      expect(saved.home?.branch).toBe("renamed-feature")
      expect(saved.baseCommit).toBe(f.base)
    } finally {
      await runtime.stop()
    }
  } finally {
    await gitAsync(f.root, ["worktree", "remove", feature])
  }
})
