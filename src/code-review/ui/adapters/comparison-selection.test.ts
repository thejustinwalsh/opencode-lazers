import { expect, test } from "bun:test"
import type { CodeReviewComparison } from "../../contract.ts"
import {
  comparisonSelectionMismatch,
  reviewTargetIsOutdated,
  selectedReviewComparison,
} from "./comparison-selection.ts"

const comparison = {
  identity: {
    projectID: "project",
    taskID: "task",
    mode: "attempt",
    attemptID: "attempt",
    comparisonID: "a".repeat(64),
  },
} as unknown as CodeReviewComparison

const state = {
  resolved: comparison,
  request: { taskID: "task", mode: "attempt" as const, attemptID: "attempt" },
  projectID: "project",
  taskID: "task",
  revisions: [],
  baselines: [],
}

test("selected comparison requires exact project, task and request identity", () => {
  expect(selectedReviewComparison(state)).toBe(comparison)
  expect(selectedReviewComparison({ ...state, projectID: "other" })).toBeUndefined()
  expect(
    selectedReviewComparison({
      ...state,
      request: { taskID: "task", mode: "attempt", attemptID: "other" },
    }),
  ).toBeUndefined()
})

test("integration selection and pinned target mismatch stay distinct", () => {
  expect(
    selectedReviewComparison({
      ...state,
      integrationID: "integration",
      integrationKey: "task\u0000integration",
    }),
  ).toBe(comparison)
  expect(
    comparisonSelectionMismatch({
      ...state,
      integrationID: "integration",
      integrationKey: "task\u0000other",
    }),
  ).toBe(true)
  expect(
    reviewTargetIsOutdated({
      ...state,
      target: { pinned: true, comparisonID: "b".repeat(64) },
      loading: false,
    }),
  ).toBe(true)
})
