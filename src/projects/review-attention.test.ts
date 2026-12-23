import { expect, test } from "bun:test"
import {
  notifyReviewAttention,
  reviewAttentionNotice,
} from "./review-attention/notification.fixture.ts"
import {
  createReviewAttentionPoller,
  type ReviewAttentionTimerDriver,
} from "./review-attention/poller.ts"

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
      Toast: { Show: (value: unknown) => toasts.push(value) } as never,
      Notifications: {
        Notify: (value: unknown) => {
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
      body: "All configured checks and approvals are complete. Open the task to inspect the current GitHub state.",
      variant: "default",
      server: "sidecar",
      sessionId: "session-1",
    },
  ])
})

function nativeCandidates(): import("./review-attention/candidates.ts").ReviewAttentionCandidate[] {
  const { reviewAttentionCandidates } = require("../../desktop/rune/review-attention.js")
  const session = (id: string, projectId: string, directory = projectId) => ({
    serverId: "local",
    id,
    projectId,
    directory,
  })
  return reviewAttentionCandidates(
    [
      session("default-b", "/default", "/default.worktrees/feature"),
      session("inactive", "/inactive"),
    ],
    session("default-a", "/default"),
  )
}
test("Rune deduplicates worktree tabs and includes the routed session", () => {
  expect(nativeCandidates().map((c) => [c.sessionID, c.location.directory])).toEqual([
    ["default-a", "/default"],
    ["inactive", "/inactive"],
  ])
})
function fakeTimers() {
  type Entry = {
    callback: () => void
    delay: number
    cancelled: boolean
    fired: boolean
  }
  const entries: Entry[] = []
  const driver: ReviewAttentionTimerDriver = {
    setTimeout(callback, delay) {
      const entry = { callback, delay, cancelled: false, fired: false }
      entries.push(entry)
      return entry
    },
    clearTimeout(handle) {
      ;(handle as Entry).cancelled = true
    },
  }
  return {
    driver,
    async fireNext() {
      const entry = entries.find((candidate) => !candidate.cancelled && !candidate.fired)
      if (!entry) return
      entry.fired = true
      entry.callback()
      await settle()
    },
    async fireLatestEvenIfCancelled() {
      const entry = entries.at(-1)
      if (!entry || entry.fired) return
      entry.fired = true
      entry.callback()
      await settle()
    },
    delays: () => entries.map((entry) => entry.delay),
  }
}

async function settle() {
  for (let index = 0; index < 32; index++) await Promise.resolve()
}

test("review-attention polls each live project once, persists deliveries, and stops on teardown", async () => {
  const candidates = nativeCandidates()
  const timers = fakeTimers()
  const calls: string[] = []
  const notified: string[] = []
  let raised: string[] = []
  let writes = 0
  const createMonitor = () =>
    createReviewAttentionPoller({
      signal: new AbortController().signal,
      timers: timers.driver,
      readSeen: () => raised,
      rememberSeen: (ids) => {
        raised = [...ids]
        writes++
      },
      query: async (candidate) => {
        calls.push(`${candidate.server}:${candidate.project}`)
        return [{ id: `action-${candidate.project}` }]
      },
      notify: async (action) => {
        notified.push(action.id)
      },
    })

  const monitor = createMonitor()
  monitor.observe([])
  await settle()
  expect(calls).toEqual([])

  monitor.observe([...candidates, candidates[0]!])
  await settle()
  expect(calls).toEqual(["local:/default", "local:/inactive"])
  expect(notified).toEqual(["action-/default", "action-/inactive"])
  expect(writes).toBe(2)
  expect(timers.delays()).toEqual([30_000])

  const rebound = candidates.map((candidate) =>
    candidate.project === "/default"
      ? {
          ...candidate,
          sessionID: "different-default-tab",
          location: { directory: "/default.worktrees/another" },
        }
      : candidate,
  )
  monitor.observe(rebound)
  await settle()
  expect(calls).toHaveLength(2)

  await timers.fireNext()
  expect(calls).toEqual(["local:/default", "local:/inactive", "local:/default", "local:/inactive"])
  expect(notified).toHaveLength(2)
  expect(writes).toBe(2)

  monitor.stop()
  const stoppedCalls = calls.length
  await timers.fireLatestEvenIfCancelled()
  expect(calls).toHaveLength(stoppedCalls)

  const reopened = createMonitor()
  reopened.observe(candidates)
  await settle()
  expect(calls.slice(-2)).toEqual(["local:/default", "local:/inactive"])
  expect(notified).toHaveLength(2)
  expect(writes).toBe(2)
  reopened.stop()
})
