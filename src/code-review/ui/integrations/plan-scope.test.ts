import { expect, test } from "bun:test"
import type { CodeReviewComparison } from "../../contract.ts"
import type { CodeReviewIntegration } from "../../integrations/contract.ts"
import type { ReviewIntegrationsTransport } from "./transport.ts"
import { planScopeSummary, resolvePlanScopeAssociation } from "./plan-scope.ts"

const projectID = "project"
const taskA = "11111111-1111-4111-8111-111111111111"
const taskB = "22222222-2222-4222-8222-222222222222"
const planID = "33333333-3333-4333-8333-333333333333"
const targetID = "44444444-4444-4444-8444-444444444444"
const baseRevision = "a".repeat(40)
const headRevision = "b".repeat(40)

const target = {
  id: targetID,
  projectID,
  taskIDs: [taskA, taskB],
  branch: "feature/review",
  baseBranch: "release/2",
  baseRevision,
  pullRequest: {
    id: "github:repo#42",
    number: 42,
    url: "https://github.com/example/repo/pull/42",
    title: "Feature",
  },
  createdAt: 1,
  updatedAt: 2,
}

function comparison(overrides: Record<string, unknown> = {}) {
  return {
    identity: {
      version: 1,
      comparisonID: "c".repeat(64),
      projectID,
      taskID: taskB,
      planID,
      attemptID: null,
      mode: "plan",
      baseRevision,
      headRevision,
      snapshotID: null,
      capturedAt: null,
      attribution: "committed",
    },
    available: true,
    unavailableReason: null,
    fileCount: 0,
    changedCount: 0,
    sides: ["base", "head"],
    sourceName: "codeReview.files",
    taskReference: "LZ-1",
    taskTitle: "Feature",
    planContext: { taskIDs: [taskA, taskB], dependencies: [], taskFiles: {} },
    ...overrides,
  } as unknown as CodeReviewComparison
}

function integration(taskID: string, associatedTarget = target): CodeReviewIntegration {
  return {
    id: "55555555-5555-4555-8555-555555555555",
    target: associatedTarget,
    taskID,
    planID,
    attemptID: null,
    sourceBaseRevision: baseRevision,
    sourceArtifactRevision: headRevision,
    sourceWorkspaceID: "worker",
    targetBeforeRevision: baseRevision,
    targetAfterRevision: headRevision,
    landedCommits: [headRevision],
    proofID: "proof",
    lineage: "proven",
    batch: null,
    createdAt: 3,
  }
}

test("Plan/PR association reads the canonical plan target", async () => {
  const requested: string[] = []
  const transport = {
    planTarget: async (taskID: string, selectedPlanID: string) => {
      requested.push(taskID, selectedPlanID)
      return target
    },
  } as unknown as ReviewIntegrationsTransport
  const result = await resolvePlanScopeAssociation({
    comparison: comparison(),
    projectID,
    integrations: transport,
    signal: new AbortController().signal,
  })
  expect(requested).toEqual([taskB, planID])
  expect(result).toEqual({ status: "available", target, baseRevision, headRevision })
})

test("Plan/PR association refuses a foreign target or mismatched base", async () => {
  for (const invalidTarget of [
    { ...target, projectID: "other" },
    { ...target, baseRevision: "d".repeat(40) },
  ]) {
    const result = await resolvePlanScopeAssociation({
      comparison: comparison(),
      projectID,
      integrations: {
        planTarget: async () => invalidTarget,
      } as unknown as ReviewIntegrationsTransport,
      signal: new AbortController().signal,
    })
    expect(result.status).toBe("unavailable")
  }
})

test("Plan/PR association exposes a missing target", async () => {
  const missing = await resolvePlanScopeAssociation({
    comparison: comparison(),
    projectID,
    integrations: { planTarget: async () => null } as unknown as ReviewIntegrationsTransport,
    signal: new AbortController().signal,
  })
  expect(missing).toEqual({ status: "home" })
})

test("a late no-target response cannot publish a fallback after cancellation", async () => {
  let finish!: (value: null) => void
  const signal = new AbortController()
  const pending = resolvePlanScopeAssociation({
    comparison: comparison(),
    projectID,
    integrations: {
      planTarget: () =>
        new Promise<null>((resolve) => {
          finish = resolve
        }),
    } as unknown as ReviewIntegrationsTransport,
    signal: signal.signal,
  })
  signal.abort()
  finish(null)
  await expect(pending).rejects.toThrow()
})

test("Plan/PR association does not infer a target for task or unavailable comparisons", async () => {
  let reads = 0
  const transport = {
    list: async () => {
      reads += 1
      return { integrations: [integration(taskA)], nextCursor: null }
    },
  } as unknown as ReviewIntegrationsTransport

  expect(
    await resolvePlanScopeAssociation({
      comparison: comparison({
        identity: { ...comparison().identity, mode: "task" },
      }),
      projectID,
      integrations: transport,
      signal: new AbortController().signal,
    }),
  ).toMatchObject({ status: "unavailable", reason: "The selected comparison has no plan scope." })
  expect(
    await resolvePlanScopeAssociation({
      comparison: comparison({ available: false, unavailableReason: "Saved plan home is stale." }),
      projectID,
      integrations: transport,
      signal: new AbortController().signal,
    }),
  ).toMatchObject({ status: "unavailable", reason: "Saved plan home is stale." })
  expect(reads).toBe(0)
})

test("Plan/PR summary links the local range without claiming a remote PR head", () => {
  expect(planScopeSummary({ status: "available", target, baseRevision, headRevision }, false)).toBe(
    `Plan/PR scope · local branch feature/review · local ${"a".repeat(7)} → ${"b".repeat(7)}`,
  )
  expect(
    planScopeSummary(
      {
        status: "available",
        target: { ...target, pullRequest: null },
        baseRevision,
        headRevision,
      },
      false,
    ),
  ).toContain("no PR attached")
  expect(
    planScopeSummary({ status: "unavailable", reason: "Plan home is stale." }, false),
  ).toContain("Plan home is stale.")
})
