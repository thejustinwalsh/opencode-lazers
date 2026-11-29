import { expect, test } from "bun:test"
import { reviewThreadRequestID } from "./request-id.ts"
import type { CodeReviewRange } from "../../discussions/contract.ts"
import type { CodeReviewSourceIdentity } from "../../contract.ts"

const source = {
  version: 1,
  projectID: "project",
  taskID: "11111111-1111-4111-8111-111111111111",
  planID: null,
  attemptID: null,
  comparisonID: "a".repeat(64),
  mode: "attempt",
  side: "head",
  path: "src/a.ts",
  revision: "b".repeat(40),
} as CodeReviewSourceIdentity
const range: CodeReviewRange = {
  startLine: 2,
  endLine: 3,
  startCol: 4,
  endCol: 9,
}

test("thread request IDs are stable for retries and bind the entire source range", async () => {
  const requestID = await reviewThreadRequestID(source, range)
  expect(requestID).toHaveLength("review-thread:".length + 64)
  expect(await reviewThreadRequestID(source, range)).toBe(requestID)
  expect(await reviewThreadRequestID({ ...source, path: "src/b.ts" }, range)).not.toBe(requestID)
  expect(await reviewThreadRequestID(source, { ...range, startCol: range.startCol + 1 })).not.toBe(
    requestID,
  )
})
