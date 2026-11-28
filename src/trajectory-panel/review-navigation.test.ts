import { describe, expect, test } from "bun:test"
import type { ReviewOpenRequest } from "../code-review/ui/state.ts"
import { openTrajectoryReview } from "./review-navigation.ts"

describe("Trajectory Review navigation", () => {
  test("pins the selected attempt and file path", () => {
    let opened: ReviewOpenRequest | undefined
    const didOpen = openTrajectoryReview({
      open: (_session, target) => (opened = target),
      session: {} as never,
      projectDirectory: "/repo",
      taskID: "task",
      attemptID: "attempt",
      reference: "LZ-1",
      path: "src/file.ts",
    })
    expect(didOpen).toBe(true)
    expect(opened).toMatchObject({
      projectDirectory: "/repo",
      taskID: "task",
      request: { mode: "attempt", attemptID: "attempt" },
      reference: "LZ-1",
      path: "src/file.ts",
    })
  })

  test("does not open without a resolved task location", () => {
    expect(
      openTrajectoryReview({
        open: () => {},
        session: {} as never,
        projectDirectory: "/repo",
      }),
    ).toBe(false)
  })
})
