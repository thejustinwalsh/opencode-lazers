import { describe, expect, test } from "bun:test"
import type { CodeReviewComparison } from "../../contract.ts"
import { reviewPinState } from "./navigation.ts"

const comparison = {
  identity: { comparisonID: "a".repeat(64) },
  available: true,
} as unknown as CodeReviewComparison

describe("pinned Review navigation", () => {
  test("waits for resolution and only applies the exact comparison", () => {
    expect(
      reviewPinState({
        pinnedTarget: true,
        pinnedComparisonID: comparison.identity.comparisonID,
        requestReady: false,
        loading: false,
        requestMatches: false,
      }),
    ).toBe("pending")
    expect(
      reviewPinState({
        pinnedTarget: true,
        pinnedComparisonID: comparison.identity.comparisonID,
        requestReady: true,
        loading: false,
        resolved: comparison,
        requestMatches: true,
      }),
    ).toBe("current")
    expect(
      reviewPinState({
        pinnedTarget: true,
        pinnedComparisonID: "b".repeat(64),
        requestReady: true,
        loading: false,
        resolved: comparison,
        requestMatches: true,
      }),
    ).toBe("outdated")
  })

  test("a missing or unavailable resolution is never presented as a newer match", () => {
    expect(
      reviewPinState({
        pinnedTarget: true,
        pinnedComparisonID: comparison.identity.comparisonID,
        requestReady: true,
        loading: false,
        requestMatches: true,
      }),
    ).toBe("outdated")
    expect(
      reviewPinState({
        pinnedTarget: true,
        pinnedComparisonID: comparison.identity.comparisonID,
        requestReady: true,
        loading: false,
        resolved: { ...comparison, available: false },
        requestMatches: true,
      }),
    ).toBe("unavailable")
  })

  test("a pinned location without a comparison identity is explicitly outdated", () => {
    expect(
      reviewPinState({
        pinnedTarget: true,
        requestReady: true,
        loading: false,
        resolved: comparison,
        requestMatches: true,
      }),
    ).toBe("outdated")
  })
})
