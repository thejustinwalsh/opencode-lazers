import { describe, expect, test } from "bun:test"
import type { ReviewOpenRequest } from "../code-review/ui/state.ts"
import { attemptFromRow } from "./rows.ts"
import { openTrajectoryReview } from "./review-navigation.ts"

describe("Trajectory Review navigation", () => {
  test("opens an active artifact-free attempt as Live and preserves its target", () => {
    let opened: ReviewOpenRequest | undefined
    const session = { server: { id: "server-exact" } }
    let openedSession: unknown
    const didOpen = openTrajectoryReview({
      open: (value, target) => {
        openedSession = value
        opened = target
      },
      session: session as never,
      projectDirectory: "/exact/project",
      taskID: "task-exact",
      attemptID: "attempt-exact",
      status: "verifying",
      artifact: null,
      reference: "LZ-1",
      path: "src/exact.ts",
    })

    expect(didOpen).toBe(true)
    expect(openedSession).toBe(session)
    expect(opened).toMatchObject({
      projectDirectory: "/exact/project",
      taskID: "task-exact",
      request: { mode: "live", attemptID: "attempt-exact" },
      reference: "LZ-1",
      path: "src/exact.ts",
    })
  })

  test("keeps retained artifacts and historical attempts in Attempt mode", () => {
    const requests: ReviewOpenRequest[] = []
    const open = (_session: unknown, target: ReviewOpenRequest) => {
      requests.push(target)
    }

    openTrajectoryReview({
      open,
      session: {} as never,
      projectDirectory: "/repo",
      taskID: "task",
      attemptID: "retained",
      status: "running",
      artifact: "artifact/path",
    })
    openTrajectoryReview({
      open,
      session: {} as never,
      projectDirectory: "/repo",
      taskID: "task",
      attemptID: "historical",
      status: "completed",
    })

    expect(requests.map((request) => request.request)).toEqual([
      { mode: "attempt", attemptID: "retained" },
      { mode: "attempt", attemptID: "historical" },
    ])
  })

  test("attempt stream state and artifact distinguish live from retained navigation", () => {
    const requests: ReviewOpenRequest[] = []
    const open = (_session: unknown, target: ReviewOpenRequest) => {
      requests.push(target)
    }
    const openRow = (row: Record<string, unknown>) => {
      const attempt = attemptFromRow(row, undefined)
      openTrajectoryReview({
        open,
        session: {} as never,
        projectDirectory: "/repo",
        taskID: "task",
        attemptID: attempt.id,
        status: attempt.state,
        artifact: attempt.artifact,
      })
    }

    openRow({
      id: "live",
      plan_id: "plan",
      number: 1,
      state: "running",
      started_at: 1,
      artifact: null,
    })
    openRow({
      id: "retained",
      plan_id: "plan",
      number: 2,
      state: "verifying",
      started_at: 2,
      artifact: "artifact/path",
    })

    expect(requests.map((request) => request.request)).toEqual([
      { mode: "live", attemptID: "live" },
      { mode: "attempt", attemptID: "retained" },
    ])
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
