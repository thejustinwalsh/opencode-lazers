import { recordCompletedReview } from "../integration-review/fixture.ts"
import { expect, test } from "bun:test"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { CodeReviewIntegrationTargetStore } from "../../src/code-review/integrations/target-store.ts"
import { git } from "../../src/runner/artifacts.ts"
import {
  countTransitions,
  drive,
  fixture,
  runPlan,
  useRuntimeFixtureCleanup,
} from "../../src/runner/runtime.fixture.ts"

useRuntimeFixtureCleanup()

type Fixture = ReturnType<typeof fixture>
const oneTask = (options: Parameters<typeof fixture>[0] = {}) =>
  fixture({ startOnly: true, delayed: true, taskFiles: [{ name: "a", path: "a.txt" }], ...options })

async function submit(f: Fixture, overrides: Record<string, unknown> = {}) {
  const { baseCommit: _base, draft: _draft, ...input } = f.inputFor(f.tasks)
  const receipt = await f.runtime.submitPlan({ ...input, ...overrides }, "owner")
  if (!("planID" in receipt)) throw new Error("Plan submission did not return a plan")
  return receipt.planID
}

function commit(directory: string, file: string, text = "unrelated\n") {
  writeFileSync(join(directory, file), text)
  git(directory, ["add", file])
  git(directory, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    `Add ${file}`,
  ])
  return git(directory, ["rev-parse", "HEAD"])
}

const contains = (f: Fixture, artifact: string, file: string) =>
  git(f.root, ["ls-tree", "-r", "--name-only", artifact]).split("\n").includes(file)

async function settle(f: Fixture) {
  await drive(f.runtime, 12)
}

for (const owner of ["live", "archived"] as const)
  test(`a finished worker is verified after its home changes branch (owner ${owner})`, async () => {
    const f = oneTask()
    const planID = await submit(f)
    await drive(f.runtime, 3)
    const attempt = f.store.attempts(planID)[0]!
    expect(attempt.state).toBe("running")
    git(f.root, ["switch", "-c", "user-branch"])
    if (owner === "archived") f.sessions.get("owner")!.archived = true
    f.completeWorker(attempt.session_id)
    await settle(f)
    expect(f.store.plan(planID)).toMatchObject({ state: "accepted", reason: null })
    expect(countTransitions(f, planID, "PLAN_STEP_FAILED")).toBe(0)
    expect(f.sessions.get(f.store.plan(planID)!.owner)).toMatchObject({
      agent: "architect",
      archived: false,
    })
    expect(git(f.root, ["branch", "--show-current"])).toBe("user-branch")
  })

test("an isolated plan runs, retries and reconciles while its home is on another branch", async () => {
  const f = oneTask()
  const planID = await submit(f, { draft: true })
  git(f.root, ["switch", "-c", "user-branch"])
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 3)
  const first = f.store.attempts(planID)[0]!
  expect(first.state).toBe("running")
  f.sessions.delete(first.session_id)
  await drive(f.runtime, 3)
  expect(f.store.plan(planID)!.state).toBe("blocked")
  await f.runtime.command(
    { requestID: "retry", planID, action: "retry", taskID: first.task_id, reason: "Lost worker" },
    "owner",
  )
  await drive(f.runtime, 3)
  expect(f.store.attempts(planID).map((attempt) => attempt.state)).toEqual(["failed", "running"])
  expect(f.store.attempts(planID)[1]!.base_commit).toBe(f.base)
})

test("an isolated plan finishes after its home worktree is removed", async () => {
  const f = oneTask()
  const home = join(`${f.root}.worktrees`, "feature-gone")
  mkdirSync(dirname(home), { recursive: true })
  git(f.root, ["worktree", "add", "-b", "feature/gone", home, f.base])
  f.sessions.get("owner")!.directory = realpathSync(home)
  const planID = await submit(f)
  await drive(f.runtime, 3)
  const attempt = f.store.attempts(planID)[0]!
  git(f.root, ["worktree", "remove", "--force", home])
  f.sessions.delete("owner")
  f.completeWorker(attempt.session_id)
  await settle(f)
  expect(f.store.plan(planID)).toMatchObject({ state: "accepted", reason: null })
  // Owner recovery continues from the canonical project; nothing recreated the user's home.
  expect(f.sessions.get(f.store.plan(planID)!.owner)?.directory).toBe(f.root)
  expect(git(f.root, ["worktree", "list"])).not.toContain("feature-gone")
})

test("a shared dispatch still waits for its home's recorded branch, and says so", async () => {
  const f = oneTask({ shared: true })
  const planID = await submit(f, { draft: true })
  git(f.root, ["switch", "-c", "user-branch"])
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 2)
  expect(f.store.attempts(planID)).toEqual([])
  expect(f.store.plan(planID)!.state).toBe("blocked")
  expect(f.store.plan(planID)!.reason).toContain("the saved worktree is on user-branch")
  git(f.root, ["switch", "main"])
  await f.runtime.command({ requestID: "reconcile", planID, action: "reconcile" }, "owner")
  await drive(f.runtime, 3)
  expect(f.store.attempts(planID).map((attempt) => attempt.state)).toEqual(["running"])
})

test("a replacement for a cancelled shared plan can dispatch the same proposal from its feature branch", async () => {
  const f = oneTask({ shared: true })
  const originalPlanID = await submit(f, { draft: true })
  const original = f.tasks[0]!
  git(f.root, ["switch", "-c", "feature/shared-replan"])
  await f.runtime.command(
    { requestID: "run-original", planID: originalPlanID, action: "run" },
    "owner",
  )
  await drive(f.runtime, 2)
  expect(f.store.plan(originalPlanID)?.state).toBe("blocked")
  expect(f.store.attempts(originalPlanID)).toHaveLength(0)
  await f.runtime.command(
    {
      requestID: "cancel-original",
      planID: originalPlanID,
      action: "cancel",
      reason: "Replan on the feature branch",
    },
    "owner",
  )
  await drive(f.runtime, 3)
  expect(f.store.plan(originalPlanID)?.state).toBe("cancelled")

  const replacement = f.repository.insert({ ...original, id: crypto.randomUUID() })
  const input = f.inputFor([original])
  const receipt = await f.runtime.submitPlan(
    {
      ...input,
      nodes: [{ ...input.nodes[0]!, taskID: replacement.id }],
      integrationOrder: [replacement.id],
      requestID: "replace-cancelled-shared-plan",
      draft: true,
    },
    "owner",
  )
  if (!("planID" in receipt)) throw new Error("Replacement did not return a plan")
  await f.runtime.command(
    { requestID: "run-replacement", planID: receipt.planID, action: "run" },
    "owner",
  )
  await drive(f.runtime, 3)
  expect(f.store.plan(receipt.planID)).toMatchObject({ state: "running", reason: null })
  expect(f.store.attempts(receipt.planID)).toEqual([
    expect.objectContaining({ task_id: replacement.id, state: "running", workspace: f.root }),
  ])
})

for (const explicit of [true, false])
  test(`an isolated plan keeps its submitted base and artifact (explicit ${explicit})`, async () => {
    const f = oneTask()
    const planID = await submit(f, { draft: true, ...(explicit ? { baseCommit: f.base } : {}) })
    commit(f.root, "before-dispatch.txt")
    await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
    await drive(f.runtime, 3)
    const attempt = f.store.attempts(planID)[0]!
    expect(attempt.base_commit).toBe(f.base)
    commit(f.root, "during-work.txt")
    f.completeWorker(attempt.session_id)
    await settle(f)
    const artifact = f.store.plan(planID)!.artifact!
    expect(f.store.plan(planID)!.state).toBe("accepted")
    expect(contains(f, artifact, "a.txt")).toBe(true)
    expect(contains(f, artifact, "before-dispatch.txt")).toBe(false)
    expect(contains(f, artifact, "during-work.txt")).toBe(false)
  })

test("a plan saved before plan homes keeps its pinned base", async () => {
  const f = oneTask({ startOnly: false })
  const planID = f.receipt.planID
  commit(f.root, "later.txt")
  await runPlan(f)
  await drive(f.runtime, 3)
  expect(f.store.attempts(planID)[0]!.base_commit).toBe(f.base)
})

test("a dependent task in a feature home starts once its prerequisite lands there", async () => {
  const f = fixture({
    startOnly: true,
    delayed: true,
    taskFiles: [
      { name: "a", path: "a.txt" },
      { name: "b", path: "b.txt" },
    ],
  })
  const home = join(`${f.root}.worktrees`, "feature-dependent")
  mkdirSync(dirname(home), { recursive: true })
  git(f.root, ["worktree", "add", "-b", "feature/dependent", home, f.base])
  f.sessions.get("owner")!.directory = realpathSync(home)
  const planID = await submit(f)
  await drive(f.runtime, 3)
  f.completeWorker(f.store.attempts(planID)[0]!.session_id)
  await settle(f)
  const first = f.store.nodes(planID)[0]!
  expect(first.state).toBe("accepted")
  git(home, ["merge", "--ff-only", first.artifact!])
  await recordCompletedReview(f.store, {
    planID,
    taskID: first.task_id,
    artifact: first.artifact!,
    targetBranch: "feature/dependent",
  })
  await f.runtime.command(
    {
      requestID: "land",
      planID,
      action: "integrated",
      taskID: first.task_id,
      artifact: first.artifact!,
      targetBranch: "feature/dependent",
      reason: "Landed in the plan home",
    },
    "owner",
  )
  await drive(f.runtime, 4)
  expect(f.store.attempts(planID)).toHaveLength(2)
  expect(f.store.attempts(planID)[1]!.base_commit).toBe(first.artifact!)
})

test("an unrelated commit on the selected target does not hold dispatch, extension or landing", async () => {
  const f = fixture({
    startOnly: true,
    independent: true,
    delayed: true,
    taskFiles: [
      { name: "a", path: "a.txt" },
      { name: "b", path: "b.txt" },
    ],
  })
  const planID = await submit(f, { draft: true })
  const [a, b] = f.tasks.map((task) => task.id)
  const target = (requestID: string, head: string, taskIDs: string[]) =>
    f.runtime.command(
      {
        requestID,
        planID,
        action: "integration-target",
        targetBranch: "main",
        expectedTargetHead: head,
        targetBaseBranch: "main",
        targetBaseRevision: f.base,
        targetTaskIDs: taskIDs,
        reason: "Land on the reviewed branch",
      },
      "owner",
    )
  await target("select", f.base, [a!])
  const advanced = commit(f.root, "docs.md")
  await target("extend", advanced, [a!, b!])
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 3)
  expect(f.store.plan(planID)!.reason).toBeNull()
  // A selected target supplies its current head: new work starts beside what already landed.
  expect(f.store.attempts(planID).map((attempt) => attempt.base_commit)).toEqual([
    advanced,
    advanced,
  ])
  for (const attempt of f.store.attempts(planID)) f.completeWorker(attempt.session_id)
  await settle(f)
  const plan = f.store.plan(planID)!
  expect(plan.state).toBe("accepted")
  git(f.root, ["merge", "--ff-only", plan.artifact!])
  for (const node of f.store.nodes(planID)) {
    await recordCompletedReview(f.store, {
      planID,
      taskID: node.task_id,
      artifact: node.artifact!,
      targetBranch: "main",
    })
    await f.runtime.command(
      {
        requestID: `land-${node.task_id}`,
        planID,
        action: "integrated",
        taskID: node.task_id,
        artifact: node.artifact!,
        targetBranch: "main",
        expectedTargetHead: plan.artifact!,
        reason: "Landed",
      },
      "owner",
    )
  }
  await recordCompletedReview(f.store, {
    planID,
    artifact: plan.artifact!,
    targetBranch: "main",
  })
  // Another unrelated commit lands between the tasks' receipts and the plan's.
  const later = commit(f.root, "more-docs.md")
  await f.runtime.command(
    {
      requestID: "land-plan",
      planID,
      action: "integrated",
      artifact: plan.artifact!,
      targetBranch: "main",
      expectedTargetHead: later,
      reason: "The accepted artifact is contained in the target",
    },
    "owner",
  )
  await drive(f.runtime, 4)
  expect(f.store.plan(planID)!.state).toBe("integrated")
  expect(new CodeReviewIntegrationTargetStore(f.repository).targetForTask(a!)).toBeDefined()
})

test("a target rewritten off its selected base holds dispatch with a way out", async () => {
  const f = oneTask()
  const planID = await submit(f, { draft: true })
  git(f.root, ["branch", "feature/x"])
  const select = (requestID: string, reason: string) =>
    f.runtime.command(
      {
        requestID,
        planID,
        action: "integration-target",
        targetBranch: "feature/x",
        expectedTargetHead: f.base,
        targetBaseBranch: "main",
        targetBaseRevision: f.base,
        targetTaskIDs: [f.tasks[0]!.id],
        reason,
      },
      "owner",
    )
  await select("select", "Land on the feature branch")
  const orphan = git(f.root, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit-tree",
    `${f.base}^{tree}`,
    "-m",
    "Unrelated history",
  ])
  git(f.root, ["update-ref", "refs/heads/feature/x", orphan])
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 2)
  expect(f.store.plan(planID)).toMatchObject({ state: "blocked" })
  expect(f.store.plan(planID)!.reason).toContain("no longer contains its selected base")
  git(f.root, ["update-ref", "refs/heads/feature/x", f.base])
  await f.runtime.command({ requestID: "reconcile", planID, action: "reconcile" }, "owner")
  await drive(f.runtime, 3)
  expect(f.store.attempts(planID).map((attempt) => attempt.state)).toEqual(["running"])
})

test("plan landing on a target that lost the artifact is still refused", async () => {
  const f = oneTask()
  const planID = await submit(f, { draft: true })
  await f.runtime.command(
    {
      requestID: "select",
      planID,
      action: "integration-target",
      targetBranch: "main",
      expectedTargetHead: f.base,
      targetBaseBranch: "main",
      targetBaseRevision: f.base,
      targetTaskIDs: [f.tasks[0]!.id],
      reason: "Land on the reviewed branch",
    },
    "owner",
  )
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 3)
  f.completeWorker(f.store.attempts(planID)[0]!.session_id)
  await settle(f)
  const plan = f.store.plan(planID)!
  expect(plan.state).toBe("accepted")
  const head = commit(f.root, "docs.md")
  await expect(
    f.runtime.command(
      {
        requestID: "land-plan",
        planID,
        action: "integrated",
        artifact: plan.artifact!,
        targetBranch: "main",
        expectedTargetHead: head,
        reason: "Not landed",
      },
      "owner",
    ),
  ).rejects.toThrow("not")
  expect(f.store.plan(planID)!.state).toBe("accepted")
})

test("parallel siblings are admitted in candidate order", async () => {
  for (let run = 0; run < 8; run++) {
    const f = fixture({ independent: true, delayed: true })
    await runPlan(f)
    await f.runtime.tick()
    expect(f.store.attempts(f.receipt.planID).map((attempt) => attempt.task_id)).toEqual(
      f.tasks.map((task) => task.id),
    )
    await f.runtime.stop()
  }
})
