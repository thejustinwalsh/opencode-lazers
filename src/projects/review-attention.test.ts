import { expect, test } from "bun:test"
import { notifyReviewAttention, reviewAttentionNotice } from "./review-attention.tsx"

const action = {
  id: "action-1",
  projectDirectory: "/project",
  targetID: "target-1",
  taskID: "task-1",
  pullRequestNumber: 42,
  pullRequestURL: "https://github.com/example/project/pull/42",
  kind: "mergeReady" as const,
  brief: "All configured checks and approvals are complete.",
}

test("review readiness raises visible attention without a resume instruction", () => {
  const notice = reviewAttentionNotice(action)
  expect(notice.title).toBe("PR #42 ready to merge")
  expect(notice.description).toContain("All configured checks and approvals are complete.")
  expect(notice.description).not.toContain("resume")
})

test("review readiness uses GUI attention without invoking a session turn", async () => {
  const toasts: unknown[] = []
  const notifications: unknown[] = []
  await notifyReviewAttention(
    {
      toast: { show: (value: unknown) => toasts.push(value) } as never,
      attention: {
        notify: async (value: unknown) => {
          notifications.push(value)
          return { notification: true, sound: true }
        },
      } as never,
    },
    action,
    { server: "sidecar", sessionID: "session-1" },
  )
  expect(toasts).toHaveLength(1)
  expect(notifications).toEqual([
    {
      id: "lazers-review-attention:action-1",
      title: "PR #42 ready to merge",
      message:
        "All configured checks and approvals are complete. Open the task to inspect the current GitHub state.",
      variant: "default",
      session: { server: "sidecar", id: "session-1" },
    },
  ])
})
