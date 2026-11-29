import { afterEach, expect, test } from "bun:test"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  makeCodeReviewFixture,
  type CodeReviewFixtureResources,
  git,
} from "../../../src/code-review/analysis/test-fixture.ts"
import {
  resolvePlanScopeAssociation,
  planScopeSummary,
} from "../../../src/code-review/ui/integrations/plan-scope.ts"
import { sinceLandedHeadChoices } from "../../../src/code-review/ui/integrations/since-heads.ts"
import {
  nativeBatchTaskID,
  prepareLandedComparisons,
  setupNativeConsumers,
} from "./native-consumers.ts"
import type { ReviewTransport } from "../../../src/code-review/ui/transport.ts"
import type { ReaderPool } from "../../../src/streams/pool.ts"
import type { StreamsService } from "../../../src/streams/rpc.ts"
import { CodeReviewIntegrationTargetStore } from "../../../src/code-review/integrations/target-store.ts"

const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
const pools: ReaderPool[] = []
const streamServices: StreamsService[] = []
const workerOnlyAttemptID = "88888888-8888-4888-8888-888888888888"

function addWorkerOnlyAttempt(fixture: ReturnType<typeof makeCodeReviewFixture>) {
  const source = join(fixture.workerWorkspace, "src/worker-only.ts")
  writeFileSync(source, "export const workerOnly = true\n")
  git(fixture.workerWorkspace, "add", "src/worker-only.ts")
  git(fixture.workerWorkspace, "commit", "-m", "worker-only artifact")
  const artifact = git(fixture.workerWorkspace, "rev-parse", "HEAD")
  fixture.repository.atomic((db) => {
    db.query(
      `INSERT INTO runner_attempts(
        id,plan_id,project_directory,task_id,number,session_id,message_id,workspace,base_commit,
        artifact,policy,state,started_at,tool_count,retry_count
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,'accepted',?,0,0)`,
    ).run(
      workerOnlyAttemptID,
      fixture.planID,
      fixture.projectDirectory,
      fixture.taskID,
      3,
      "session-worker-only",
      "message-worker-only",
      fixture.workerWorkspace,
      fixture.second,
      artifact,
      "{}",
      3,
    )
    db.query("UPDATE runner_nodes SET artifact=? WHERE plan_id=? AND task_id=?").run(
      artifact,
      fixture.planID,
      fixture.taskID,
    )
    db.query("UPDATE runner_plans SET artifact=? WHERE id=?").run(artifact, fixture.planID)
  })
}

async function changedPaths(transport: ReviewTransport, comparisonID: string, signal: AbortSignal) {
  const paths: string[] = []
  await transport.files(
    { comparisonID, side: "head", changedOnly: true },
    (rows) => {
      for (const row of rows) if (typeof row.path === "string") paths.push(row.path)
    },
    signal,
  )
  return paths
}

afterEach(async () => {
  for (const service of streamServices.splice(0)) service.dispose()
  for (const pool of pools.splice(0)) await pool.close()
  for (const repository of resources.repositories.splice(0)) repository.close()
  for (const root of resources.roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("registered target identifies an empty plan range before any landing", async () => {
  const fixture = makeCodeReviewFixture(resources)
  fixture.repository.atomic((db) => {
    db.query("UPDATE runner_plans SET owner=?, artifact=NULL WHERE id=?").run(
      "ses_owner",
      fixture.planID,
    )
    db.query("UPDATE runner_nodes SET artifact=NULL WHERE plan_id=?").run(fixture.planID)
  })
  git(fixture.projectDirectory, "branch", "feature/empty", fixture.base)
  const targets = new CodeReviewIntegrationTargetStore(fixture.repository)
  fixture.repository.atomic((db) =>
    targets.createOrExtendIn(db, {
      projectID: "project",
      taskIDs: [fixture.taskID],
      branch: "feature/empty",
      baseBranch: "main",
      baseRevision: fixture.base,
      expectedHead: fixture.base,
      currentHead: fixture.base,
      pullRequest: {
        id: "pr-empty",
        number: 5,
        url: "https://example.invalid/pull/5",
        title: null,
      },
    }),
  )
  const { transport } = setupNativeConsumers(fixture, { pools, streamServices })
  const signal = new AbortController().signal
  const comparison = await transport.resolve(
    { taskID: fixture.taskID, mode: "plan", planID: fixture.planID },
    signal,
  )
  expect(comparison.identity.baseRevision).toBe(fixture.base)
  expect(comparison.identity.headRevision).toBe(fixture.base)
  const association = await resolvePlanScopeAssociation({
    comparison,
    projectID: "project",
    integrations: transport.integrations!,
    signal,
  })
  expect(association).toMatchObject({
    status: "available",
    target: { branch: "feature/empty", baseBranch: "main", pullRequest: { number: 5 } },
  })
  expect((await transport.integrations!.list(fixture.taskID, null, signal)).integrations).toEqual(
    [],
  )
})

test("native plan scope follows the selected PR branch and excludes an unlanded worker artifact", async () => {
  const fixture = makeCodeReviewFixture(resources)
  fixture.repository.atomic((db) =>
    db.query("UPDATE runner_plans SET owner=? WHERE id=?").run("ses_owner", fixture.planID),
  )
  git(fixture.projectDirectory, "branch", "feature/changes", fixture.second)
  const landed = await prepareLandedComparisons(fixture)
  addWorkerOnlyAttempt(fixture)
  const { transport } = setupNativeConsumers(fixture, { pools, streamServices })
  const signal = new AbortController().signal

  const plan = await transport.resolve(
    { taskID: fixture.taskID, mode: "plan", planID: fixture.planID },
    signal,
  )
  expect(plan.identity).toMatchObject({
    mode: "plan",
    baseRevision: fixture.base,
    headRevision: fixture.second,
  })
  const planPaths = await changedPaths(transport, plan.identity.comparisonID, signal)
  expect(planPaths).toContain("src/a.ts")
  expect(planPaths).toContain("src/new-empty.ts")
  expect(planPaths).not.toContain("src/worker-only.ts")

  const task = await transport.resolve({ taskID: fixture.taskID, mode: "task" }, signal)
  expect(task.identity.attemptID).toBe(workerOnlyAttemptID)
  expect(await changedPaths(transport, task.identity.comparisonID, signal)).toContain(
    "src/worker-only.ts",
  )

  const association = await resolvePlanScopeAssociation({
    comparison: plan,
    projectID: "project",
    integrations: transport.integrations!,
    signal,
  })
  expect(association).toMatchObject({
    status: "available",
    target: {
      branch: "feature/changes",
      pullRequest: {
        number: 42,
        url: "https://example.invalid/pull/42",
      },
    },
    baseRevision: fixture.base,
    headRevision: fixture.second,
  })
  expect(planScopeSummary(association, false)).toContain(
    `local ${fixture.base.slice(0, 7)} → ${fixture.second.slice(0, 7)}`,
  )
  expect(association.status === "available" && association.target.pullRequest?.url).toBe(
    "https://example.invalid/pull/42",
  )
  const pinnedSource = fixture.resolver.sourceIdentity(plan, "head", "src/a.ts")
  const pinnedWindow = await transport.source(pinnedSource, 1, 1, signal)

  git(fixture.projectDirectory, "checkout", "feature/changes")
  writeFileSync(join(fixture.projectDirectory, "src/a.ts"), "export const answer = 4\n")
  writeFileSync(
    join(fixture.projectDirectory, "src/architect-resolution.ts"),
    "export const resolution = true\n",
  )
  git(fixture.projectDirectory, "add", "src/a.ts", "src/architect-resolution.ts")
  git(fixture.projectDirectory, "commit", "-m", "architect branch resolution")
  const refreshedHead = git(fixture.projectDirectory, "rev-parse", "HEAD")
  const targetStore = new CodeReviewIntegrationTargetStore(fixture.repository)
  const targetID = landed.headRecord.target!.id
  fixture.repository.atomic((db) =>
    targetStore.advanceObservedHeadIn(db, targetID, fixture.second, refreshedHead, 13),
  )
  fixture.repository.atomic((db) =>
    targetStore.createOrExtendIn(db, {
      projectID: "project",
      taskIDs: [fixture.taskID, nativeBatchTaskID],
      branch: "feature/changes",
      baseBranch: "main",
      baseRevision: fixture.base,
      expectedHead: refreshedHead,
      currentHead: refreshedHead,
      pullRequest: {
        id: "pr-43",
        number: 43,
        url: "https://example.invalid/pull/43",
        title: "Changes, updated",
      },
      now: 14,
    }),
  )
  const refreshedPlan = await transport.resolve(
    { taskID: fixture.taskID, mode: "plan", planID: fixture.planID },
    signal,
  )
  expect(refreshedPlan.identity).toMatchObject({
    baseRevision: fixture.base,
    headRevision: refreshedHead,
  })
  const refreshedPaths = await changedPaths(transport, refreshedPlan.identity.comparisonID, signal)
  expect(refreshedPaths).toContain("src/architect-resolution.ts")
  expect(refreshedPaths).not.toContain("src/worker-only.ts")
  const refreshedAssociation = await resolvePlanScopeAssociation({
    comparison: refreshedPlan,
    projectID: "project",
    integrations: transport.integrations!,
    signal,
  })
  expect(refreshedAssociation).toMatchObject({
    status: "available",
    target: {
      branch: "feature/changes",
      baseRevision: fixture.base,
      pullRequest: {
        number: 43,
        url: "https://example.invalid/pull/43",
      },
    },
    baseRevision: fixture.base,
    headRevision: refreshedHead,
  })
  expect(await transport.source(pinnedSource, 1, 1, signal)).toEqual(pinnedWindow)

  const baseReviewed = await transport.markReviewed(
    landed.base.comparison,
    "review-plan-since-base",
    signal,
  )
  const integrationPage = await transport.integrations!.list(fixture.taskID, null, signal)
  const headChoices = await sinceLandedHeadChoices({
    taskID: fixture.taskID,
    baseComparisonID: baseReviewed.comparisonID,
    baselines: [baseReviewed],
    integrations: integrationPage.integrations,
    transport: transport.integrations!,
    signal,
  })
  expect(headChoices.map((choice) => choice.value)).toEqual([`integration:${landed.headRecord.id}`])
  const unreviewedLandedHead = await transport.resolve(
    {
      taskID: fixture.taskID,
      mode: "since",
      baseComparisonID: baseReviewed.comparisonID,
      headComparisonID: landed.head.comparison.identity.comparisonID,
    },
    signal,
  )
  expect(unreviewedLandedHead.identity).toMatchObject({
    baseRevision: fixture.first,
    headRevision: fixture.second,
  })

  const workerComparison = await transport.resolve(
    { taskID: fixture.taskID, mode: "attempt", attemptID: workerOnlyAttemptID },
    signal,
  )
  await expect(
    transport.resolve(
      {
        taskID: fixture.taskID,
        mode: "since",
        baseComparisonID: baseReviewed.comparisonID,
        headComparisonID: workerComparison.identity.comparisonID,
      },
      signal,
    ),
  ).rejects.toThrow("Since-review head must be reviewed or a proven landed comparison")
})
