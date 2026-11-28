import { describe, expect, test } from "bun:test"
import type { ReviewOpenRequest } from "../code-review/ui/state.ts"
import { openRadarReview } from "./review-navigation.ts"

describe("Radar Changes navigation", () => {
  const session = { server: { id: "server-exact" } } as never

  test("opens a running artifact-free attempt as Live without losing its target", () => {
    let opened: { session: unknown; target: ReviewOpenRequest } | undefined
    const didOpen = openRadarReview({
      open: (openedSession, target) => (opened = { session: openedSession, target }),
      session,
      projectDirectory: "/exact/project",
      taskID: "task-exact",
      attemptID: "attempt-exact",
      status: "running",
      path: "src/exact.ts",
    })

    expect(didOpen).toBe(true)
    expect(opened?.session).toBe(session)
    expect(opened?.target).toEqual({
      projectDirectory: "/exact/project",
      taskID: "task-exact",
      request: { mode: "live", attemptID: "attempt-exact" },
      path: "src/exact.ts",
    })
  })

  test("keeps retained artifacts and historical attempts in Attempt mode", () => {
    const targets: ReviewOpenRequest[] = []
    const open = (_session: unknown, target: ReviewOpenRequest) => {
      targets.push(target)
    }

    openRadarReview({
      open,
      session,
      projectDirectory: "/repo",
      taskID: "task",
      attemptID: "retained",
      status: "verifying",
      artifact: "artifact/path",
    })
    openRadarReview({
      open,
      session,
      projectDirectory: "/repo",
      taskID: "task",
      attemptID: "historical",
      status: "completed",
    })

    expect(targets.map((target) => target.request)).toEqual([
      { mode: "attempt", attemptID: "retained" },
      { mode: "attempt", attemptID: "historical" },
    ])
  })
})
