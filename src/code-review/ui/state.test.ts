import { describe, expect, test } from "bun:test"
import { initialReviewView, navigate } from "./state.ts"

describe("Review navigation state", () => {
  test("keeps explicit attempt and source context while preserving reader preferences", () => {
    const existing = {
      ...initialReviewView,
      taskID: "old",
      layout: "split" as const,
      wrap: true,
      request: { mode: "since" as const, baseAttemptID: "base", headAttemptID: "head" },
    }
    const next = navigate(existing, {
      projectDirectory: "/repo",
      taskID: "task",
      request: { mode: "attempt", attemptID: "attempt" },
      path: "src/file.ts",
      side: "base",
      startLine: 4,
      endLine: 5,
      comparisonID: "a".repeat(64),
    })
    expect(next).toMatchObject({
      taskID: "task",
      request: { mode: "attempt", attemptID: "attempt" },
      target: {
        path: "src/file.ts",
        side: "base",
        startLine: 4,
        endLine: 5,
        comparisonID: "a".repeat(64),
        pinned: true,
      },
      layout: "split",
      wrap: true,
    })
  })

  test("marks imported path links pinned even when they predate comparison IDs", () => {
    const next = navigate(initialReviewView, {
      projectDirectory: "/repo",
      taskID: "task",
      pinned: true,
      request: { mode: "attempt", attemptID: "attempt" },
      path: "src/file.ts",
      startLine: 4,
    })
    expect(next.target).toMatchObject({ path: "src/file.ts", pinned: true })
  })
})
