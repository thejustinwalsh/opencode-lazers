import { expect, test } from "bun:test"
import type { CodeReviewResolver } from "../comparisons/resolver.ts"
import { CodeReviewSourceIdentitySchema } from "../contract.ts"
import { CodeReviewIntegrationSchema } from "../integrations/contract.ts"
import type { CodeReviewIntegrationStore } from "../integrations/store.ts"
import { CodeReviewThreadSchema } from "./contract.ts"
import { reviewIntegrationNavigation } from "./integration-navigation.ts"

const taskID = "70cc1c08-0530-43ad-aad2-70b934243dbd"
const comparisonID = "a".repeat(64)
const source = CodeReviewSourceIdentitySchema.parse({
  version: 1,
  projectID: "project",
  taskID,
  planID: null,
  attemptID: null,
  comparisonID,
  mode: "task",
  side: "head",
  path: "src/example.ts",
  revision: "b".repeat(40),
})
const thread = CodeReviewThreadSchema.parse({
  id: "2a603907-c884-40ae-b2e8-99be1958a646",
  projectID: "project",
  taskID,
  anchor: {
    id: "ae5ea2d1-2418-4ab3-b773-b5d222b5f874",
    source,
    range: { startLine: 1, endLine: 1, startCol: 0, endCol: 3 },
    excerpt: "foo",
    createdAt: 1,
  },
  state: "open",
  revision: 1,
  correctionTaskID: null,
  createdAt: 1,
  updatedAt: 1,
})
const integration = CodeReviewIntegrationSchema.parse({
  id: "724f0384-9018-49e4-8fbe-7e5e999a9db1",
  target: null,
  taskID,
  planID: null,
  attemptID: null,
  sourceBaseRevision: null,
  sourceArtifactRevision: null,
  sourceWorkspaceID: null,
  targetBeforeRevision: null,
  targetAfterRevision: null,
  landedCommits: [],
  proofID: null,
  lineage: "uncertain",
  batch: null,
  createdAt: 1,
})

test("legacy or source-less integration records never become comparison navigation", async () => {
  const store = {
    integrations: () => ({ integrations: [integration], nextCursor: null }),
    comparisonID: () => comparisonID,
  } as unknown as CodeReviewIntegrationStore
  const result = await reviewIntegrationNavigation({
    integrations: store,
    resolver: { projectID: "project" } as CodeReviewResolver,
    thread,
    taskID,
    taskReference: "LZ-286",
    signal: new AbortController().signal,
  })
  expect(result.integrations).toEqual([
    {
      integrationID: integration.id,
      targetID: null,
      lineage: "uncertain",
      comparisonID: null,
      baseRevision: null,
      headRevision: null,
      location: { status: "unavailable" },
    },
  ])
})
