import { expect, test } from "bun:test"
import type { HostSession, RunnerHost } from "../host.ts"
import { deliverReviewAction, type ReviewActionDeliveryRuntime } from "./review-action-delivery.ts"
import type { PrReviewAction } from "./review-watch.ts"

import { fixture, useRuntimeFixtureCleanup } from "../runtime.fixture.ts"
import { IntegrationReviewStore } from "../integration-review/store.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"

useRuntimeFixtureCleanup()

test("PR feedback after an ownership transfer reaches the current owner of the reviewed plan", async () => {
  const f = fixture()
  new IntegrationReviewStore(f.repository)
  new CodeReviewIntegrationTargetStore(f.repository)
  const a = { ...action("feedback"), projectDirectory: f.root, taskID: f.tasks[0]!.id }
  f.store.atomic((db) => {
    db.query(
      `INSERT INTO runner_integration_reviews(id,project_directory,plan_id,scope,task_ids_json,artifact,target_id,target_branch,baseline_head,candidate_head,checks_json,participants_json,state,architect_session_id,reason,created_at,updated_at)
    VALUES('r',?,?,'task',?,'candidate',?,'main','base','head','[]','[]','landed','original','review',1,1)`,
    ).run(f.root, f.receipt.planID, JSON.stringify([a.taskID]), a.targetID)
    db.query("UPDATE runner_plans SET owner='successor' WHERE id=?").run(f.receipt.planID)
  })
  const { value, notices } = runtime(undefined)
  value.store = f.store
  value.directory = f.root
  value.host = { ...value.host, session: async (id) => ({ ...session, id }) }
  f.store.setArchitectContact("paused", "Pause during recovery")
  expect(await deliverReviewAction(value, a, new AbortController().signal)).toBe("retry")
  expect(notices).toHaveLength(0)
  f.store.setArchitectContact("enabled", "")
  expect(await deliverReviewAction(value, a, new AbortController().signal)).toBe("delivered")
  expect(notices.map((n) => n.sessionID)).toEqual(["successor"])
  await f.runtime.command(
    { requestID: "cancel-reviewed-plan", planID: f.receipt.planID, action: "cancel" },
    "owner",
  )
  expect(
    await deliverReviewAction(value, { ...a, kind: "mergeReady" }, new AbortController().signal),
  ).toBe("retry")
  expect(notices).toHaveLength(1)
})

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
  notify?: (
    input: {
      sessionID: string
      id: string
      text: string
      resume: boolean
    },
    beforeSubmit?: () => void,
  ) => Promise<void>,
) {
  const notices: Array<{ sessionID: string; id: string; text: string; resume: boolean }> = []
  const host = {
    session: async () => current,
    notify:
      notify ??
      (async (input: (typeof notices)[number], beforeSubmit?: () => void) => {
        beforeSubmit?.()
        notices.push(input)
      }),
  } as unknown as RunnerHost
  const value: ReviewActionDeliveryRuntime = {
    directory: "/project",
    projectID: "project",
    store: {
      read: () => binding,
      architectContactPaused: () => false,
      effectiveDispatchPause: () => undefined,
    } as never,
    host,
    validArchitect: (candidate) => candidate?.agent === "architect" && !candidate.archived,
  }
  return { value, notices }
}

test("delivers actionable feedback to the exact Architect with a stable native ID", async () => {
  const fixture = runtime({ planID: "plan-1", sessionID: session.id })
  const feedback = {
    ...action("feedback"),
    brief:
      "review:123 — fix the missing fallback. https://github.com/example/project/pull/42#pullrequestreview-123",
  }
  expect(await deliverReviewAction(fixture.value, feedback, new AbortController().signal)).toBe(
    "delivered",
  )
  expect(fixture.notices).toHaveLength(1)
  expect(fixture.notices[0]).toMatchObject({
    sessionID: session.id,
    id: "msg_lazers_review_action-1",
    resume: true,
  })
  expect(fixture.notices[0]!.text).toContain("Reviewer feedback needs attention")
  const packet = fixture.notices[0]!.text
  for (const value of [
    feedback.id,
    feedback.taskID,
    feedback.head,
    feedback.brief,
    "acknowledge-feedback",
    "question tool",
  ])
    expect(packet).toContain(value)
  expect(packet).not.toContain("gh api --hostname")
  const followUp = { ...feedback, followUp: true }
  expect(await deliverReviewAction(fixture.value, followUp, new AbortController().signal)).toBe(
    "delivered",
  )
  expect(fixture.notices.at(-1)?.id).toBe("msg_lazers_review_action-1_followup")
})

test("human readiness is visible without creating a model turn", async () => {
  const fixture = runtime({ planID: "plan-1", sessionID: session.id })
  await deliverReviewAction(fixture.value, action("humanReviewReady"), new AbortController().signal)
  expect(fixture.notices[0]?.resume).toBe(false)
})

test("merge readiness wakes the bound Architect with its existing authorization", async () => {
  const fixture = runtime({ planID: "plan-1", sessionID: session.id })
  const ready = action("mergeReady")
  expect(await deliverReviewAction(fixture.value, ready, new AbortController().signal)).toBe(
    "delivered",
  )
  expect(fixture.notices).toHaveLength(1)
  expect(fixture.notices[0]).toMatchObject({ sessionID: session.id, resume: true })
  expect(fixture.notices[0]?.text).toContain(ready.head)
  expect(fixture.notices[0]?.text).toContain("user already authorized this landing")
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

test.each([
  ["lease lost", "feedback", "retry"],
  ["contact paused", "feedback", "retry"],
  ["dispatch paused", "feedback", "retry"],
  ["plan changed", "feedback", "retry"],
  ["session changed", "feedback", "retry"],
  ["contact paused", "mergeReady", "retry"],
  ["dispatch paused", "mergeReady", "retry"],
] as const)("%s during native target lookup for %s stays %s", async (change, kind, result) => {
  const lookupStarted = Promise.withResolvers<void>()
  const finishLookup = Promise.withResolvers<void>()
  const submitted: Array<{ sessionID: string; id: string; text: string; resume: boolean }> = []
  const binding = { planID: "plan-1", sessionID: session.id }
  const { value } = runtime(binding, session, async (input, beforeSubmit) => {
    lookupStarted.resolve()
    await finishLookup.promise
    beforeSubmit?.()
    submitted.push(input)
  })
  let current = true
  const lease = {
    signal: new AbortController().signal,
    assertCurrent() {
      if (!current) throw new Error("Review action lease was lost")
    },
  }
  const pending = deliverReviewAction(value, action(kind), lease.signal, lease)
  await lookupStarted.promise
  if (change === "lease lost") current = false
  if (change === "contact paused") value.store.architectContactPaused = () => true
  if (change === "dispatch paused")
    value.store.effectiveDispatchPause = () => ({ reason: "Paused", untilPlans: [] })
  if (change === "plan changed") value.store.read = <T>() => ({ ...binding, planID: "plan-2" }) as T
  if (change === "session changed")
    value.store.read = <T>() => ({ ...binding, sessionID: "successor" }) as T
  finishLookup.resolve()
  expect(await pending).toBe(result)
  if (result === "retry") expect(submitted).toHaveLength(0)
  else expect(submitted).toMatchObject([{ sessionID: session.id, resume: false }])
})
