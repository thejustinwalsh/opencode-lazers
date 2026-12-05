import { expect, test } from "bun:test"
import type { HostSession, RunnerHost } from "../host.ts"
import { deliverReviewAction, type ReviewActionDeliveryRuntime } from "./review-action-delivery.ts"
import type { PrReviewAction } from "./review-watch.ts"

const session: HostSession = {
  id: "architect-session",
  projectID: "project",
  directory: "/project",
  agent: "architect",
  archived: false,
  busy: false,
  pendingInput: false,
  pendingForms: 0,
  pendingPermissions: 0,
  messages: [],
  tokens: null,
  tools: 0,
  cost: null,
}

function action(kind: PrReviewAction["kind"]): PrReviewAction {
  return {
    id: "action-1",
    taskID: "task-1",
    targetID: "target-1",
    projectDirectory: "/project",
    head: "a".repeat(40),
    pullRequestNumber: 42,
    pullRequestURL: "https://github.com/example/project/pull/42",
    kind,
    brief: "A current review fact changed.",
  }
}

function runtime(
  binding: { planID: string; sessionID: string } | undefined,
  current: HostSession | null = session,
  notify?: (input: {
    sessionID: string
    id: string
    text: string
    resume: boolean
  }) => Promise<void>,
) {
  const notices: Array<{ sessionID: string; id: string; text: string; resume: boolean }> = []
  const host = {
    session: async () => current,
    notify:
      notify ??
      (async (input: (typeof notices)[number]) => {
        notices.push(input)
      }),
  } as unknown as RunnerHost
  const value: ReviewActionDeliveryRuntime = {
    directory: "/project",
    projectID: "project",
    store: {
      read: () => binding,
    } as never,
    host,
    validArchitect: (candidate) => candidate?.agent === "architect" && !candidate.archived,
  }
  return { value, notices }
}

test("delivers actionable feedback to the exact Architect with a stable native ID", async () => {
  const fixture = runtime({ planID: "plan-1", sessionID: session.id })
  expect(
    await deliverReviewAction(fixture.value, action("feedback"), new AbortController().signal),
  ).toBe("delivered")
  expect(fixture.notices).toHaveLength(1)
  expect(fixture.notices[0]).toMatchObject({
    sessionID: session.id,
    id: "msg_lazers_review_action-1",
    resume: true,
  })
  expect(fixture.notices[0]!.text).toContain("Reviewer feedback needs attention")
})

test("human readiness is visible without creating a model turn", async () => {
  const fixture = runtime({ planID: "plan-1", sessionID: session.id })
  await deliverReviewAction(fixture.value, action("mergeReady"), new AbortController().signal)
  expect(fixture.notices[0]?.resume).toBe(false)
})

test("a waiting human question is not resumed by reviewer feedback", async () => {
  const waiting = { ...session, pendingInput: true }
  const fixture = runtime({ planID: "plan-1", sessionID: waiting.id }, waiting)
  expect(
    await deliverReviewAction(fixture.value, action("feedback"), new AbortController().signal),
  ).toBe("retry")
  expect(fixture.notices).toHaveLength(0)
})

test("a busy Architect keeps the wake pending until it can be dispatched", async () => {
  const busy = { ...session, busy: true }
  const fixture = runtime({ planID: "plan-1", sessionID: busy.id }, busy)
  expect(
    await deliverReviewAction(fixture.value, action("checkFailed"), new AbortController().signal),
  ).toBe("retry")
  expect(fixture.notices).toHaveLength(0)
})

test("missing task binding or session stays retryable", async () => {
  const missingBinding = runtime(undefined)
  expect(
    await deliverReviewAction(
      missingBinding.value,
      action("feedback"),
      new AbortController().signal,
    ),
  ).toBe("retry")
  const missingSession = runtime({ planID: "plan-1", sessionID: session.id }, null)
  expect(
    await deliverReviewAction(
      missingSession.value,
      action("feedback"),
      new AbortController().signal,
    ),
  ).toBe("retry")
})

test("a lost native acknowledgement remains retryable with the same message ID", async () => {
  let attempts = 0
  const notices: Array<{ sessionID: string; id: string; text: string; resume: boolean }> = []
  const fixture = runtime({ planID: "plan-1", sessionID: session.id }, session, async (input) => {
    attempts++
    if (attempts === 1) {
      notices.push(input)
      throw new Error("native response was lost after admission")
    }
    notices.push(input)
  })
  expect(
    await deliverReviewAction(fixture.value, action("feedback"), new AbortController().signal),
  ).toBe("retry")
  expect(
    await deliverReviewAction(fixture.value, action("feedback"), new AbortController().signal),
  ).toBe("delivered")
  expect(notices.map((notice) => notice.id)).toEqual([
    "msg_lazers_review_action-1",
    "msg_lazers_review_action-1",
  ])
})
