import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { CodeReviewIntegrationTargetStore } from "../../src/code-review/integrations/target-store.ts"
import { inspectPlan } from "../../src/runner/inspection.ts"
import {
  capturePlanWorkspace,
  observePlanWorkspace,
} from "../../src/runner/plan-workspace/binding.ts"
import { fixture, useRuntimeFixtureCleanup } from "../../src/runner/runtime.fixture.ts"
import { git } from "../../src/runner/artifacts.ts"
import { PlanInput } from "../../src/runner/schema.ts"

const remove: string[] = []
useRuntimeFixtureCleanup()
afterEach(() => {
  for (const path of remove.splice(0)) rmSync(path, { recursive: true, force: true })
})

function nativeWorktreeFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lazers-plan-home-")))
  remove.push(root)
  const home = `${root}.feature-home`
  remove.push(home)
  git(root, ["init", "--initial-branch=main"])
  writeFileSync(join(root, "seed.txt"), "main\n")
  git(root, ["add", "seed.txt"])
  git(root, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "main baseline",
  ])
  const mainHead = git(root, ["rev-parse", "HEAD"])
  mkdirSync(dirname(home), { recursive: true })
  git(root, ["worktree", "add", "-b", "feature/home", home, mainHead])
  writeFileSync(join(home, "feature.txt"), "feature\n")
  git(home, ["add", "feature.txt"])
  git(home, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "feature source",
  ])
  return { root, home, mainHead }
}

test("creator binding captures a native feature worktree and observes its evolving head", async () => {
  const { root, home, mainHead } = nativeWorktreeFixture()
  const sourceHead = git(home, ["rev-parse", "HEAD"])
  const captured = await capturePlanWorkspace(
    { id: "creator", projectID: "project", directory: home, archived: false },
    "project",
    root,
  )
  expect(captured.binding).toMatchObject({
    directory: realpathSync(home),
    branch: "feature/home",
    sourceHead,
    sourceMode: "home-head",
    creatorSessionID: "creator",
  })
  expect(captured.observation.head).not.toBe(mainHead)

  writeFileSync(join(home, "resolution.txt"), "architect resolution\n")
  git(home, ["add", "resolution.txt"])
  git(home, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "architect resolution",
  ])
  const current = await observePlanWorkspace(root, captured.binding)
  expect(current.head).not.toBe(sourceHead)
  expect(current.branch).toBe("feature/home")
})

test("creator validation rejects foreign or dead sessions and never recreates a missing home", async () => {
  const { root, home } = nativeWorktreeFixture()
  const foreign = realpathSync(mkdtempSync(join(tmpdir(), "lazers-plan-home-foreign-")))
  remove.push(foreign)
  git(foreign, ["init", "--initial-branch=main"])
  writeFileSync(join(foreign, "file.txt"), "foreign\n")
  git(foreign, ["add", "file.txt"])
  git(foreign, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "foreign baseline",
  ])
  await expect(
    capturePlanWorkspace(
      { id: "foreign", projectID: "project", directory: foreign, archived: false },
      "project",
      root,
    ),
  ).rejects.toThrow("another Git repository")
  await expect(
    capturePlanWorkspace(
      { id: "archived", projectID: "project", directory: home, archived: true },
      "project",
      root,
    ),
  ).rejects.toThrow("live same-project")

  const captured = await capturePlanWorkspace(
    { id: "creator", projectID: "project", directory: home, archived: false },
    "project",
    root,
  )
  git(home, ["checkout", "--detach"])
  await expect(observePlanWorkspace(root, captured.binding)).rejects.toThrow(
    "expected feature/home",
  )
  rmSync(home, { recursive: true, force: true })
  await expect(observePlanWorkspace(root, captured.binding)).rejects.toThrow("will not recreate")
  expect(existsDirectory(home)).toBe(false)
})

test("a legacy plan without a home keeps the canonical directory as recorded, including a symlinked spelling", async () => {
  const { root } = nativeWorktreeFixture()
  const alias = `${root}-alias`
  symlinkSync(root, alias)
  remove.push(alias)
  const observed = await observePlanWorkspace(alias, undefined)
  expect(observed.directory).toBe(alias)
  expect(observed.branch).toBe("main")
  expect(observed.head).toBe(git(root, ["rev-parse", "HEAD"]))
})

function existsDirectory(path: string): boolean {
  try {
    return realpathSync(path).length > 0
  } catch {
    return false
  }
}

test("public plan submission persists the creator's home and inspection separates origin from observation", async () => {
  const f = fixture({ shared: true, startOnly: true })
  const home = join(`${f.root}.worktrees`, "feature-public")
  mkdirSync(dirname(home), { recursive: true })
  git(f.root, ["worktree", "add", "-b", "feature/public", home, f.base])
  writeFileSync(join(home, "feature.txt"), "public feature\n")
  git(home, ["add", "feature.txt"])
  git(home, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "feature baseline",
  ])
  const featureHead = git(home, ["rev-parse", "HEAD"])
  f.sessions.get("owner")!.directory = realpathSync(home)
  const { baseCommit: _oldBase, ...input } = f.input
  const receipt = await f.runtime.submitPlan({ ...input, draft: true }, "owner")
  if (!("planID" in receipt)) throw new Error("Plan submission did not return a plan")
  const plan = f.store.plan(receipt.planID)!
  const saved = PlanInput.parse(JSON.parse(plan.body))
  expect(saved.baseCommit).toBe(featureHead)
  expect(saved.home).toMatchObject({
    directory: realpathSync(home),
    branch: "feature/public",
    sourceHead: featureHead,
    sourceMode: "home-head",
    creatorSessionID: "owner",
  })

  const observation = await observePlanWorkspace(f.root, saved.home)
  f.store.recordOnce(plan.id, null, "PLAN_HOME_OBSERVED", {
    directory: observation.directory,
    branch: observation.branch,
    head: observation.head,
  })
  const inspected = inspectPlan(f.store, { full: true, planID: plan.id }) as unknown as {
    planWorkspace: {
      origin: {
        creatorSessionID: string
        directory: string
        branch: string
        startingRevision: string
      }
      observed: { head: string }
    }
  }
  expect(inspected.planWorkspace.origin).toEqual({
    creatorSessionID: "owner",
    directory: realpathSync(home),
    branch: "feature/public",
    startingRevision: featureHead,
  })
  expect(inspected.planWorkspace.observed.head).toBe(featureHead)
})

test("an explicit historical baseline remains distinct from the bound home HEAD", async () => {
  const f = fixture({ shared: true, startOnly: true, delayed: true })
  const home = join(`${f.root}.worktrees`, "feature-explicit")
  mkdirSync(dirname(home), { recursive: true })
  git(f.root, ["worktree", "add", "-b", "feature/explicit", home, f.base])
  writeFileSync(join(home, "feature.txt"), "newer home source\n")
  git(home, ["add", "feature.txt"])
  git(home, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "newer feature source",
  ])
  const homeHead = git(home, ["rev-parse", "HEAD"])
  f.sessions.get("owner")!.directory = realpathSync(home)
  const receipt = await f.runtime.submitPlan(
    { ...f.input, baseCommit: f.base, draft: true },
    "owner",
  )
  if (!("planID" in receipt)) throw new Error("Plan submission did not return a plan")
  const plan = f.store.plan(receipt.planID)!
  const saved = PlanInput.parse(JSON.parse(plan.body))
  expect(saved.baseCommit).toBe(f.base)
  expect(saved.home).toMatchObject({
    sourceHead: homeHead,
    sourceMode: "explicit-baseline",
    branch: "feature/explicit",
  })

  await f.runtime.command(
    { requestID: "run-explicit-baseline", planID: plan.id, action: "run" },
    "owner",
  )
  await f.runtime.tick()
  expect(f.store.attempts(plan.id)[0]).toMatchObject({
    workspace: realpathSync(home),
    base_commit: f.base,
  })
})

test("manual Start and missing-owner recovery retain the caller's worktree, not task provenance", async () => {
  const f = fixture({ shared: true, startOnly: true, delayed: true })
  const home = join(`${f.root}.worktrees`, "feature-start")
  mkdirSync(dirname(home), { recursive: true })
  git(f.root, ["worktree", "add", "-b", "feature/start", home, f.base])
  writeFileSync(join(home, "feature.txt"), "start feature\n")
  git(home, ["add", "feature.txt"])
  git(home, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "feature start baseline",
  ])
  const featureHead = git(home, ["rev-parse", "HEAD"])
  const starter = {
    ...f.sessions.get("owner")!,
    id: "feature-starter",
    directory: realpathSync(home),
  }
  f.sessions.set(starter.id, starter)
  f.sessions.delete("owner")
  const result = await f.runtime.startTask({
    taskID: f.tasks[0]!.id,
    revision: 1,
    sessionID: starter.id,
  })
  const plan = f.store.plan(result.planID)!
  const saved = PlanInput.parse(JSON.parse(plan.body))
  expect(saved.baseCommit).toBe(featureHead)
  expect(saved.home).toMatchObject({
    directory: realpathSync(home),
    branch: "feature/start",
    sourceHead: featureHead,
    creatorSessionID: starter.id,
  })
  expect(f.store.attempts(plan.id)[0]?.workspace).toBe(realpathSync(home))
  expect(f.store.continuation(plan.id)?.directory).toBe(realpathSync(home))
  expect(f.sessions.get(plan.owner)?.directory).toBe(realpathSync(home))
  expect(f.store.repository.get(f.tasks[0]!.id)?.provenance.startingRevision).toEqual({
    kind: "git",
    commit: f.base,
  })
  await f.runtime.stop()
})

test("public admission dispatches matching scopes concurrently in distinct shared plan homes", async () => {
  const f = fixture({ shared: true, startOnly: true, delayed: true, independent: true })
  const homeA = join(`${f.root}.worktrees`, "feature-a")
  const homeB = join(`${f.root}.worktrees`, "feature-b")
  mkdirSync(dirname(homeA), { recursive: true })
  git(f.root, ["worktree", "add", "-b", "feature/a", homeA, f.base])
  git(f.root, ["worktree", "add", "-b", "feature/b", homeB, f.base])
  for (const [home, name] of [
    [homeA, "feature-a"],
    [homeB, "feature-b"],
  ] as const) {
    writeFileSync(join(home, "marker.txt"), `${name}\n`)
    git(home, ["add", "marker.txt"])
    git(home, [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      name,
    ])
  }
  const owner = f.sessions.get("owner")!
  const ownerA = { ...owner, id: "owner-a", directory: realpathSync(homeA) }
  const ownerB = { ...owner, id: "owner-b", directory: realpathSync(homeB) }
  f.sessions.set(ownerA.id, ownerA)
  f.sessions.set(ownerB.id, ownerB)
  const taskA = f.createTask("feature A", "same.ts", ["same.ts"])
  const taskB = f.createTask("feature B", "same.ts", ["same.ts"])
  const { baseCommit: _baseA, ...inputA } = f.inputFor([taskA], { requestID: "feature-a" })
  const { baseCommit: _baseB, ...inputB } = f.inputFor([taskB], { requestID: "feature-b" })
  const planA = await f.runtime.submitPlan(inputA, ownerA.id)
  const planB = await f.runtime.submitPlan(inputB, ownerB.id)
  if (!("planID" in planA) || !("planID" in planB))
    throw new Error("Feature plan submission did not return both plans")
  const planAID = planA.planID
  const planBID = planB.planID
  const heads = [git(homeA, ["rev-parse", "HEAD"]), git(homeB, ["rev-parse", "HEAD"])]
  await f.runtime.command(
    {
      requestID: "target-feature-a",
      planID: planAID,
      action: "integration-target",
      targetBranch: "feature/a",
      expectedTargetHead: heads[0],
      targetBaseBranch: "main",
      targetBaseRevision: f.base,
      targetTaskIDs: [taskA.id],
      targetPullRequest: {
        id: "github:example/repository#101",
        number: 101,
        url: "https://github.com/example/repository/pull/101",
        title: "Feature A",
      },
      reason: "Bind plan A to its feature PR.",
    },
    ownerA.id,
  )
  await f.runtime.command(
    {
      requestID: "target-feature-b",
      planID: planBID,
      action: "integration-target",
      targetBranch: "feature/b",
      expectedTargetHead: heads[1],
      targetBaseBranch: "main",
      targetBaseRevision: f.base,
      targetTaskIDs: [taskB.id],
      targetPullRequest: {
        id: "github:example/repository#102",
        number: 102,
        url: "https://github.com/example/repository/pull/102",
        title: "Feature B",
      },
      reason: "Bind plan B to its feature PR.",
    },
    ownerB.id,
  )
  await f.runtime.command({ requestID: "run-feature-a", planID: planAID, action: "run" }, ownerA.id)
  await f.runtime.command({ requestID: "run-feature-b", planID: planBID, action: "run" }, ownerB.id)
  await f.runtime.tick()

  expect(
    f.store
      .activeProjectAttempts()
      .map((attempt) => attempt.plan_id)
      .sort(),
  ).toEqual([...[planAID, planBID].sort()])
  expect(f.store.attempts(planAID).map((attempt) => attempt.workspace)).toContain(
    realpathSync(homeA),
  )
  expect(f.store.attempts(planBID).map((attempt) => attempt.workspace)).toContain(
    realpathSync(homeB),
  )
  expect(f.store.attempts(planAID)[0]?.workspace).not.toBe(f.root)
  expect(f.store.attempts(planBID)[0]?.workspace).not.toBe(f.root)
  expect(f.store.attempts(planAID)[0]?.base_commit).toBe(heads[0])
  expect(f.store.attempts(planBID)[0]?.base_commit).toBe(heads[1])
  expect(new CodeReviewIntegrationTargetStore(f.repository).targetForTask(taskA.id)).toMatchObject({
    target: { branch: "feature/a", pullRequest: { number: 101 } },
  })
  expect(new CodeReviewIntegrationTargetStore(f.repository).targetForTask(taskB.id)).toMatchObject({
    target: { branch: "feature/b", pullRequest: { number: 102 } },
  })
  expect(f.store.repository.projectDirectory).toBe(f.root)
  await f.runtime.stop()
})
