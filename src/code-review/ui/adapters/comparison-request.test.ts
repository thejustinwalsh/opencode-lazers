import { describe, expect, test } from "bun:test"
import type { CodeReviewComparison, CodeReviewReviewedBaseline } from "../../contract.ts"
import type { Revision } from "../model/request.ts"
import { comparisonMatchesRequest } from "./comparison-request.ts"

const comparison = {
  identity: {
    taskID: "task",
    mode: "since",
    attemptID: "head",
    baseRevision: "base-revision",
  },
} as unknown as CodeReviewComparison

const revision = {
  attemptID: "base-attempt",
  artifactRevision: "base-revision",
} as Revision

describe("comparison request identity", () => {
  test("matches the exact attempt and its requested baseline", () => {
    expect(
      comparisonMatchesRequest(
        comparison,
        {
          taskID: "task",
          mode: "since",
          baseAttemptID: "base-attempt",
          headAttemptID: "head",
        },
        [revision],
      ),
    ).toBe(true)
    expect(
      comparisonMatchesRequest(
        comparison,
        {
          taskID: "task",
          mode: "since",
          baseAttemptID: "other",
          headAttemptID: "head",
        },
        [revision],
      ),
    ).toBe(false)
  })

  test("requires the reviewed baseline's exact head revision", () => {
    const baseline = {
      comparisonID: "baseline",
      identity: { headRevision: "base-revision" },
    } as unknown as CodeReviewReviewedBaseline
    expect(
      comparisonMatchesRequest(
        comparison,
        {
          taskID: "task",
          mode: "since",
          baseComparisonID: "baseline",
          headAttemptID: "head",
        },
        [],
        [baseline],
      ),
    ).toBe(true)
  })
})
