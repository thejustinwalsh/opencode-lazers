import { describe, expect, test } from "bun:test"
import { reviewModeOptions } from "./mode-options.ts"

describe("Review mode options", () => {
  test("offers modes supported by current retained choices", () => {
    expect(
      reviewModeOptions({
        artifactCount: 0,
        attemptCount: 1,
        reviewedCount: 0,
        hasMoreHistory: true,
        hasMoreReviewed: false,
        hasLatestRetained: true,
        hasPlan: false,
      }),
    ).toEqual([
      { value: "task", label: "Task" },
      { value: "attempt", label: "Attempt" },
      { value: "since", label: "Since review" },
      { value: "live", label: "Live" },
    ])
  })

  test("hides attempt and since when neither retained work nor baselines exist", () => {
    expect(
      reviewModeOptions({
        artifactCount: 0,
        attemptCount: 1,
        reviewedCount: 0,
        hasMoreHistory: false,
        hasMoreReviewed: false,
        hasLatestRetained: false,
        hasPlan: false,
      }).map((choice) => choice.value),
    ).toEqual(["task", "live"])
  })
})
