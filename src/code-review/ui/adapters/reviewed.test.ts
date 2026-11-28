import { describe, expect, test } from "bun:test"
import type { CodeReviewComparison, CodeReviewReviewedBaseline } from "../../contract.ts"
import { checkedReviewedBaseline, checkedReviewedPage } from "./reviewed.ts"

const identity: CodeReviewComparison["identity"] = {
  version: 1,
  comparisonID: "a".repeat(64),
  projectID: "project",
  taskID: "11111111-1111-4111-8111-111111111111",
  planID: null,
  attemptID: "22222222-2222-4222-8222-222222222222",
  mode: "attempt",
  baseRevision: "1".repeat(40),
  headRevision: "2".repeat(40),
  snapshotID: null,
  capturedAt: null,
  attribution: "committed",
}
const comparison = { identity } as CodeReviewComparison
const baseline = {
  baselineID: "b".repeat(64),
  projectID: identity.projectID,
  taskID: identity.taskID,
  comparisonID: identity.comparisonID,
  identity,
  reviewedAt: 10,
} as CodeReviewReviewedBaseline

describe("reviewed baseline adapter", () => {
  test("accepts only a page for the requested task", () => {
    const page = { taskID: identity.taskID, baselines: [baseline], nextCursor: null }
    expect(checkedReviewedPage(page, identity.taskID)).toBe(page)
    expect(checkedReviewedPage({ ...page, taskID: "other" }, identity.taskID)).toBeUndefined()
    expect(
      checkedReviewedPage(
        {
          ...page,
          baselines: [{ ...baseline, taskID: "other" }],
        },
        identity.taskID,
      ),
    ).toBeUndefined()
  })

  test("accepts a mark only for the exact comparison identity", () => {
    expect(checkedReviewedBaseline(baseline, comparison)).toBe(baseline)
    expect(() =>
      checkedReviewedBaseline(
        { ...baseline, identity: { ...identity, capturedAt: 11 } },
        comparison,
      ),
    ).toThrow("different comparison")
  })
})
