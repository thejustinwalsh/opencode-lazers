import { expect, test } from "bun:test"
import { rpcIntegrationTransport } from "./transport.ts"
import type {
  CodeReviewIntegratedComparison,
  CodeReviewIntegration,
} from "../../integrations/contract.ts"
import type { CodeReviewComparison } from "../../contract.ts"

const projectID = "project"
const taskID = "11111111-1111-4111-8111-111111111111"
const batchTaskID = "66666666-6666-4666-8666-666666666666"
const integrationID = "22222222-2222-4222-8222-222222222222"
const before = "a".repeat(40)
const after = "b".repeat(40)
const integration = {
  id: integrationID,
  target: {
    id: "33333333-3333-4333-8333-333333333333",
    projectID,
    taskIDs: [taskID, batchTaskID],
    branch: "feature/review",
    baseBranch: "main",
    baseRevision: before,
    pullRequest: {
      id: "pull-request",
      number: 42,
      url: "https://example.com/pull/42",
      title: "Landed changes",
    },
    createdAt: 1,
    updatedAt: 2,
  },
  taskID,
  planID: null,
  attemptID: "44444444-4444-4444-8444-444444444444",
  sourceBaseRevision: "c".repeat(40),
  sourceArtifactRevision: "d".repeat(40),
  sourceWorkspaceID: "workspace",
  targetBeforeRevision: before,
  targetAfterRevision: after,
  landedCommits: [after],
  proofID: "proof",
  lineage: "proven",
  batch: {
    batchID: "55555555-5555-4555-8555-555555555555",
    taskIDs: [taskID, batchTaskID],
  },
  createdAt: 3,
} satisfies CodeReviewIntegration

const comparison: CodeReviewComparison = {
  identity: {
    version: 1,
    comparisonID: "e".repeat(64),
    projectID,
    taskID,
    planID: null,
    attemptID: integration.attemptID,
    mode: "since",
    baseRevision: before,
    headRevision: after,
    snapshotID: null,
    capturedAt: 3,
    attribution: "committed",
  },
  available: true,
  unavailableReason: null,
  fileCount: 1,
  changedCount: 1,
  sides: ["base", "head"],
  sourceName: "codeReview.files",
  taskReference: "LZ-12",
  taskTitle: "Review",
  planContext: null,
}

function transport(response: CodeReviewIntegratedComparison["comparison"]) {
  const calls: unknown[] = []
  const client = {
    rpc: () => ({
      list: async (input: unknown) => {
        calls.push(["list", input])
        return { integrations: [integration], nextCursor: null }
      },
      resolve: async (input: unknown) => {
        calls.push(["resolve", input])
        return { integration, comparison: response }
      },
    }),
  }
  return {
    calls,
    transport: rpcIntegrationTransport({
      client: client as unknown as { rpc(contract: unknown): unknown },
      sessionID: "ses-review",
      projectID,
      projectDirectory: "/repo",
      signal: new AbortController().signal,
    }),
  }
}

test("integration transport retains actual landed ranges and source/batch identity", async () => {
  const fixture = transport(comparison)
  const page = await fixture.transport.list(taskID, null, new AbortController().signal)
  expect(page.integrations[0]).toMatchObject({
    id: integrationID,
    targetBeforeRevision: before,
    targetAfterRevision: after,
    attemptID: integration.attemptID,
    batch: { batchID: integration.batch.batchID, taskIDs: integration.batch.taskIDs },
  })
  const resolved = await fixture.transport.resolve(
    taskID,
    integrationID,
    new AbortController().signal,
  )
  expect(resolved.comparison.identity).toMatchObject({
    baseRevision: before,
    headRevision: after,
  })
  expect(fixture.calls).toHaveLength(2)
})

test("integration transport rejects a target diff outside the selected landed range", async () => {
  const fixture = transport({
    ...comparison,
    identity: { ...comparison.identity, headRevision: "f".repeat(40) },
  })
  await expect(
    fixture.transport.resolve(taskID, integrationID, new AbortController().signal),
  ).rejects.toThrow("outside the selected landed range")
})
