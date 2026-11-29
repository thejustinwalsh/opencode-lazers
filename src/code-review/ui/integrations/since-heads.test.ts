import { expect, test } from "bun:test"
import type { CodeReviewReviewedBaseline } from "../../contract.ts"
import type { CodeReviewIntegration } from "../../integrations/contract.ts"
import type { ReviewIntegrationsTransport } from "./transport.ts"
import { sinceLandedHeadChoices } from "./since-heads.ts"

const taskID = "11111111-1111-4111-8111-111111111111"
const planID = "22222222-2222-4222-8222-222222222222"
const attemptID = "33333333-3333-4333-8333-333333333333"
const targetID = "44444444-4444-4444-8444-444444444444"
const baselineID = "a".repeat(64)
const before = "b".repeat(40)
const baseHead = "c".repeat(40)
const nextHead = "d".repeat(40)

const target = {
  id: targetID,
  projectID: "project",
  taskIDs: [taskID],
  branch: "feature/since",
  baseBranch: "main",
  baseRevision: "e".repeat(40),
  pullRequest: {
    id: "pr-42",
    number: 42,
    url: "https://example.test/pull/42",
    title: "Review",
  },
  createdAt: 1,
  updatedAt: 2,
}

function integration(
  id: string,
  range: { before: string; after: string },
  createdAt: number,
  targetIDValue = targetID,
): CodeReviewIntegration {
  return {
    id,
    target: { ...target, id: targetIDValue },
    taskID,
    planID,
    attemptID,
    sourceBaseRevision: range.before,
    sourceArtifactRevision: range.after,
    sourceWorkspaceID: "worker",
    targetBeforeRevision: range.before,
    targetAfterRevision: range.after,
    landedCommits: [range.after],
    proofID: `proof-${id}`,
    lineage: "proven",
    batch: null,
    createdAt,
  }
}

const baseIntegration = integration(
  "55555555-5555-4555-8555-555555555555",
  { before, after: baseHead },
  1,
)

const baseline = {
  comparisonID: baselineID,
  identity: {
    mode: "since",
    projectID: "project",
    taskID,
    planID,
    attemptID,
    baseRevision: before,
    headRevision: baseHead,
  },
  reviewedAt: 1,
} as unknown as CodeReviewReviewedBaseline

test("Since head choices use only later proven integrations on the reviewed target", async () => {
  const later = integration(
    "66666666-6666-4666-8666-666666666666",
    { before: baseHead, after: nextHead },
    2,
  )
  const wrongTarget = integration(
    "77777777-7777-4777-8777-777777777777",
    { before: baseHead, after: "f".repeat(40) },
    3,
    "88888888-8888-4888-8888-888888888888",
  )
  const earlier = integration(
    "99999999-9999-4999-8999-999999999999",
    { before: "1".repeat(40), after: before },
    0,
  )
  const choices = await sinceLandedHeadChoices({
    taskID,
    baseComparisonID: baselineID,
    baselines: [baseline],
    integrations: [baseIntegration, later, wrongTarget, earlier],
    transport: {
      resolve: async (resolvedTaskID: string, integrationID: string) => ({
        integration: baseIntegration,
        comparison: {
          identity: {
            comparisonID: integrationID === baseIntegration.id ? baselineID : "0".repeat(64),
          },
          available: true,
        },
      }),
    } as unknown as ReviewIntegrationsTransport,
    signal: new AbortController().signal,
  })

  expect(choices).toEqual([
    {
      value: `integration:${later.id}`,
      label: `Landed · feature/since · PR #42 · ${baseHead.slice(0, 7)} → ${nextHead.slice(0, 7)} · ${later.id.slice(0, 8)}`,
    },
  ])
})

test("Since head choices do not invent a target for an ordinary reviewed snapshot", async () => {
  const ordinaryBaseline = {
    ...baseline,
    identity: { ...baseline.identity, mode: "attempt" },
  } as CodeReviewReviewedBaseline
  const resolve = async () => {
    throw new Error("a non-integrated baseline cannot trigger target resolution")
  }
  expect(
    await sinceLandedHeadChoices({
      taskID,
      baseComparisonID: baselineID,
      baselines: [ordinaryBaseline],
      integrations: [baseIntegration],
      transport: { resolve } as unknown as ReviewIntegrationsTransport,
      signal: new AbortController().signal,
    }),
  ).toEqual([])
})
