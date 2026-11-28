import { describe, expect, test } from "bun:test"
import type { CodeReviewComparison } from "../../contract.ts"
import { checkedComparison } from "./comparison.ts"

const comparison = {
  identity: {
    projectID: "project",
    taskID: "11111111-1111-4111-8111-111111111111",
    mode: "attempt",
    attemptID: "22222222-2222-4222-8222-222222222222",
  },
} as unknown as CodeReviewComparison

describe("comparison selection adapter", () => {
  test("accepts only a response for the selected project, task and attempt", () => {
    const request = {
      taskID: comparison.identity.taskID,
      mode: "attempt" as const,
      attemptID: comparison.identity.attemptID!,
    }
    expect(checkedComparison(comparison, request, "project")).toBe(comparison)
    expect(() => checkedComparison(comparison, request, "other")).toThrow("different project")
    expect(() =>
      checkedComparison(
        comparison,
        { ...request, attemptID: "33333333-3333-4333-8333-333333333333" },
        "project",
      ),
    ).toThrow("different project")
  })
})
