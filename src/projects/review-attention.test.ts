import { expect, test } from "bun:test"
import {
  notifyReviewAttention,
  reviewAttentionNotice,
} from "./review-attention/notification.fixture.ts"
import type { MountedSession, SessionRef } from "@opencode/plugin/gui"
import { reviewAttentionCandidates } from "./review-attention/candidates.ts"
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

test("review-attention candidates use current and inactive tabs, not worktree history", () => {
  const projects = [
    { id: "default", canonical: "/default", sandboxes: [] },
    { id: "inactive", canonical: "/inactive", sandboxes: [] },
  ]
  const server = {
    id: "local",
    data: {
      project: { list: () => projects },
      session: {
        get: (id: string) =>
          [
            { id: "active-default", projectID: "default", agent: "architect" },
            { id: "worktree-default", projectID: "default", agent: "implementor" },
            { id: "inactive", projectID: "inactive", agent: "architect" },
            { id: "0-unbound", projectID: "default" },
          ].find((session) => session.id === id),
      },
    },
  }
  const session = (id: string, directory: string, workspaceID?: string) =>
    ({
      key: `local\n${id}`,
      id,
      pending: false,
      server,
      location: { directory, ...(workspaceID ? { workspaceID } : {}) },
    }) as unknown as SessionRef
  const current = {
    ...session("active-default", "/default", "default-workspace"),
    project: { id: "default", worktree: "/default/" },
    listedProject: undefined,
  } as unknown as MountedSession

  expect(
    reviewAttentionCandidates(
      [
        session("worktree-default", "/default.worktrees/feature"),
        session("inactive", "/unindexed/subdirectory", "inactive-workspace"),
        session("0-unbound", "/default/unbound"),
        session("active-default", "/default", "default-workspace"),
        session("retired", "/old-worktree/removed"),
      ],
      current,
    ),
  ).toEqual([
    {
      server: "local",
      project: "/default",
      sessionID: "active-default",
      location: { directory: "/default", workspaceID: "default-workspace" },
    },
    {
      server: "local",
      project: "/inactive",
      sessionID: "inactive",
      location: { directory: "/unindexed/subdirectory", workspaceID: "inactive-workspace" },
    },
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
  const projects = [
    { id: "default", canonical: "/default", sandboxes: [] },
    { id: "inactive", canonical: "/inactive", sandboxes: [] },
  ]
  const server = {
    id: "local",
    data: {
      project: { list: () => projects },
      session: {
        get: (id: string) =>
          [
            { id: "default-a", projectID: "default", agent: "architect" },
            { id: "default-b", projectID: "default", agent: "implementor" },
            { id: "inactive", projectID: "inactive", agent: "architect" },
          ].find((session) => session.id === id),
      },
    },
  }
  const session = (id: string, directory: string) =>
    ({
      key: `local\n${id}`,
      id,
      pending: false,
      server,
      location: { directory },
    }) as unknown as SessionRef
  const candidates = reviewAttentionCandidates(
    [
      session("default-a", "/default"),
      session("default-b", "/default.worktrees/feature"),
      session("inactive", "/inactive"),
    ],
    {
      ...session("default-a", "/default"),
      project: { id: "default", worktree: "/default" },
      listedProject: undefined,
    } as unknown as MountedSession,
  )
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
