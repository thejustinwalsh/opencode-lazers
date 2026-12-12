import { expect, test } from "bun:test"

import { retireOutboxLifecycle } from "./retire-gates.ts"
import {
  architectBacklog,
  acceptIntegrationReview,
  acceptPlan,
  countArchitectContact,
  deliverPendingOutcomes,
  drive,
  fallowFinding,
  fixture,
  handOverPlan,
  includeArtifact,
  outboxStates,
  prepareIdleArchitect,
  registeredIntegrationReview,
  reopenRuntime,
  reviewOf,
  runPlan,
  transitions,
  withoutDraft,
  useRuntimeFixtureCleanup,
} from "./runtime.fixture.ts"

useRuntimeFixtureCleanup()

test("submitting a plan admits it; only an explicit draft waits for run", async () => {
  const f = fixture({ startOnly: true })
  const admitted = (await f.runtime.submitPlan(
    withoutDraft(f.inputFor(f.tasks.slice(0, 1), { requestID: "submit-admit" })),
    "owner",
  )) as { planID: string }
  expect(f.store.plan(admitted.planID)!.state).toBe("running")
  expect(f.store.latestTransition(admitted.planID, null, "ADMITTED")).toBeDefined()

  const drafted = (await f.runtime.submitPlan(
    { ...f.inputFor(f.tasks.slice(1), { requestID: "submit-draft" }), draft: true },
    "owner",
  )) as { planID: string }
  await f.runtime.tick()
  expect(f.store.plan(drafted.planID)!.state).toBe("draft")
  await f.runtime.command(
    {
      requestID: "run-explicit-draft",
      planID: drafted.planID,
      action: "run",
    },
    "owner",
  )
  expect(f.store.plan(drafted.planID)!.state).toBe("running")
})

test("submission reports a blocked admission without claiming a worker could start", async () => {
  const f = fixture({ startOnly: true, shared: true })
  f.host.workerModel = async () => undefined
  const receipt = await f.runtime.submitPlan(withoutDraft(f.inputFor(f.tasks)), "owner")
  if (!("planID" in receipt)) throw new Error("Submission did not save the plan")
  expect(receipt).toMatchObject({
    status: "submitted",
    admitted: false,
    reason: expect.stringContaining("Select a native model"),
  })
  expect(f.store.plan(receipt.planID)?.state).toBe("blocked")
  expect(f.store.attempts(receipt.planID)).toHaveLength(0)
})

test("a draft that was never explicitly drafted is admitted by the scheduler", async () => {
  const f = fixture({ startOnly: true })
  const { planID } = f.store.submit(
    withoutDraft(f.inputFor(f.tasks.slice(0, 1), { requestID: "legacy-draft" })),
    "owner",
  )
  expect(f.store.plan(planID)!.state).toBe("draft")
  await drive(f.runtime, 2)
  expect(f.store.plan(planID)!.state).not.toBe("draft")
})

test("a cancelled never-dispatched plan can be resubmitted through the runtime API", async () => {
  const f = fixture({ startOnly: true })
  const task = f.tasks[0]!
  const original = (await f.runtime.submitPlan(
    f.inputFor([task], { requestID: "cancelled-plan" }),
    "owner",
  )) as { planID: string }

  await f.runtime.command(
    { requestID: "cancel-before-dispatch", planID: original.planID, action: "cancel" },
    "owner",
  )
  expect(f.store.attempts(original.planID)).toHaveLength(0)

  const replay = await f.runtime.submitPlan(
    f.inputFor([task], { requestID: "cancelled-plan" }),
    "owner",
  )
  expect(replay).toMatchObject({ status: "submitted", planID: original.planID, version: 1 })
  expect(f.store.plan(original.planID)).toMatchObject({ owner: "owner", state: "cancelling" })

  const replacement = (await f.runtime.submitPlan(
    f.inputFor([task], { requestID: "replacement-plan" }),
    "owner",
  )) as { planID: string }

  expect(replacement.planID).not.toBe(original.planID)
  expect(f.store.plan(replacement.planID)).toMatchObject({ owner: "owner", state: "draft" })
  expect(
    f.store.latestTransition(original.planID, task.id, "NODE_RELEASED_FOR_REPLANNING"),
  ).toMatchObject({
    taskID: task.id,
    releasedPlanID: original.planID,
    planID: replacement.planID,
    owner: "owner",
  })
  expect(
    f.store.atomic((db) =>
      db.query("SELECT plan_id FROM runner_nodes WHERE task_id=?").all(task.id),
    ),
  ).toEqual([{ plan_id: replacement.planID }])
})

test("resubmission refuses an in-flight cancellation without changing its owner", async () => {
  const f = fixture({ delayed: true })
  await runPlan(f)
  await f.runtime.tick()
  const original = f.store.plan(f.receipt.planID)!
  expect(f.store.attempts(original.id)).toHaveLength(1)

  await f.runtime.command(
    { requestID: "cancel-dispatched-plan", planID: original.id, action: "cancel" },
    "owner",
  )
  await expect(
    f.runtime.submitPlan(
      f.inputFor([f.tasks[0]!], { requestID: "replacement-for-dispatched-task" }),
      "owner",
    ),
  ).rejects.toThrow("is already planned")
  expect(f.store.plan(original.id)).toMatchObject({ owner: "owner", state: "cancelling" })
})

test("any live Architect of the project may command a plan without changing its owner", async () => {
  const f = fixture()
  const planID = f.receipt.planID
  f.sessions.set("successor", { ...structuredClone(f.sessions.get("owner")!), id: "successor" })
  await f.runtime.command({ requestID: "run-by-successor", planID, action: "run" }, "successor")
  const plan = f.store.plan(planID)!
  expect(plan.owner).toBe("owner")
  expect(plan.state).toBe("running")
  expect(f.store.latestTransition(planID, null, "OWNER_ADOPTED")).toBeUndefined()
  await expect(
    f.runtime.command(
      { requestID: "rejected-by-successor", planID, action: "schedule" },
      "successor",
    ),
  ).rejects.toThrow("Scheduling changes require a reason")
  expect(f.store.plan(planID)!.owner).toBe("owner")
  expect(f.store.latestTransition(planID, null, "OWNER_ADOPTED")).toBeUndefined()
  await f.runtime.command(
    {
      requestID: "pause-by-successor",
      planID,
      action: "pause",
      reason: "A live Architect may pause another Architect's plan",
    },
    "successor",
  )
  expect(f.store.dispatchPause(planID)).toMatchObject({
    reason: "A live Architect may pause another Architect's plan",
  })
  expect(f.store.plan(planID)!.owner).toBe("owner")
  await expect(
    f.runtime.command(
      {
        requestID: "pause-by-stranger",
        planID,
        action: "pause",
        reason: "A session that is not an Architect cannot command",
      },
      "not-a-session",
    ),
  ).rejects.toThrow("live Architect session")
  expect(f.store.plan(planID)!.owner).toBe("owner")
  expect(f.store.latestTransition(planID, null, "OWNER_ADOPTED")).toBeUndefined()
})

test("a missing owner is replaced by a fresh Architect and the routing reason is recorded", async () => {
  const f = fixture()
  const planID = f.receipt.planID
  await runPlan(f)
  f.sessions.get("owner")!.archived = true
  await drive(f.runtime, 2)
  const routed = (f.store.detail(planID).activity as { event: string; payload: string }[])
    .filter((row) => row.event === "ARCHITECT_ROUTED")
    .map((row) => JSON.parse(row.payload) as { reason: string; action: string })
  expect(routed).toContainEqual(expect.objectContaining({ reason: "missing", action: "fresh" }))
  expect(f.store.plan(planID)!.owner).not.toBe("owner")
})

test("an adopted session that disappears gets a new binding and first ask without a second compaction", async () => {
  const compacted: string[] = []
  let control: import("./host.ts").RunnerHostMessage | undefined
  const f = fixture({
    delayed: true,
    compactionHost: {
      message: async (sessionID, controlID) =>
        compacted.includes(sessionID) && controlID === control?.id ? control : undefined,
      requestCompaction: async (id, controlID) => {
        control = { id: controlID, text: "", compaction: "running" }
        compacted.push(id)
      },
    },
  })
  const planID = f.receipt.planID
  const taskID = f.tasks[0]!.id
  const queue = (id: string, sessionID: string, status: string, resume = 1) => {
    const payload = { planID, version: f.store.plan(planID)!.version, status, taskID }
    f.store.atomic((db) =>
      db
        .query(
          `INSERT INTO runner_outbox(id,plan_id,session_id,message_id,payload,state,resume)
      VALUES(?,?,?,?,?,'pending',?)`,
        )
        .run(id, planID, sessionID, id, JSON.stringify(payload), resume),
    )
  }
  f.sessions.delete("owner")
  queue("first-ask", "owner", "takeover-ready")
  await f.runtime.tick()
  const retained = f.store.plan(planID)!.owner
  expect(retained).not.toBe("owner")
  expect(f.notifications.some((n) => n.sessionID === retained && n.text.includes(taskID))).toBe(
    true,
  )
  expect(compacted).toEqual([])

  const native = f.sessions.get(retained)!
  native.createdAt = 1
  native.activityAt = 2
  native.model = { providerID: "openai", id: "subscription", variant: "high" }
  f.store.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_dispatch_cache
    (project_directory,session_id,provider,model,started_at,ttl_ms,expires_at,source)
    VALUES(?,?,'openai','subscription',2,1,3,'default')`,
      )
      .run(f.repository.projectDirectory, retained),
  )
  queue("passive", retained, "takeover-ready", 0)
  await f.runtime.tick()
  expect(compacted).toEqual([])
  queue("review-return", retained, "queue-review")
  await f.runtime.tick()
  expect(compacted).toEqual([retained])
  const sentBeforeCoalescing = f.notifications.length
  queue("new-carrier", retained, "takeover-continued", 0)
  await f.runtime.tick()
  expect(f.notifications).toHaveLength(sentBeforeCoalescing)
  control!.compaction = "completed"
  await f.runtime.tick()
  expect(f.notifications.at(-1)?.text).toContain("LAZERS Architect context reset")
  expect(f.notifications.at(-1)?.text).toContain(taskID)
  expect(compacted).toEqual([retained])
  queue("return", retained, "takeover-continued")
  await f.runtime.tick()
  expect(compacted).toEqual([retained, retained])

  f.sessions.delete(retained)
  await f.runtime.tick()
  const replacement = f.store.plan(planID)!.owner
  expect(replacement).not.toBe(retained)
  expect(
    f.store.read((db) =>
      db.query("SELECT 1 FROM runner_dispatch_cache WHERE session_id=?").get(retained),
    ),
  ).toBeNull()
  expect(
    f.store.read((db) =>
      db.query("SELECT 1 FROM runner_dispatch_resets WHERE session_id=?").get(retained),
    ),
  ).toBeNull()
  expect(f.store.continuation(planID)?.session_id).toBe(replacement)
  expect(f.notifications.some((n) => n.sessionID === replacement && n.text.includes(taskID))).toBe(
    true,
  )
  await f.runtime.tick()
  expect(compacted).toEqual([retained, retained])
})

test("a cancelled prerequisite plan drops its edge, notifies the Architect and does not hold dependents", async () => {
  const f = fixture({ startOnly: true, independent: true })
  const first = f.store.submit(
    f.inputFor(f.tasks.slice(0, 1), { requestID: "prerequisite" }),
    "owner",
  )
  const second = f.store.submit(
    { ...f.inputFor(f.tasks.slice(1), { requestID: "dependent" }), afterPlans: [first.planID] },
    "owner",
  )
  await runPlan(f, first.planID, "run-prerequisite")
  await f.runtime.command(
    {
      requestID: "cancel-prerequisite",
      planID: first.planID,
      action: "cancel",
      reason: "Cancel the prerequisite",
    },
    "owner",
  )
  await drive(f.runtime, 6)
  expect(f.store.plan(first.planID)!.state).toBe("cancelled")
  await runPlan(f, second.planID, "run-dependent")
  await drive(f.runtime, 6)
  const dependent = f.store.plan(second.planID)!
  expect(JSON.parse(dependent.body).afterPlans).toEqual([])
  expect(dependent.reason ?? "").not.toContain("Prerequisite cancelled")
  const dropped = f.store.latestTransition<{ planPrerequisites: string[] }>(
    second.planID,
    null,
    "DEPENDENCY_EDGE_DROPPED",
  )
  expect(dropped?.planPrerequisites).toEqual([first.planID])
})

test("Start from a non-Architect session admits the plan without an Architect command", async () => {
  const f = fixture({ startOnly: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  f.sessions.get("owner")!.agent = "build"
  const result = await f.runtime.startTask({
    taskID: f.tasks[0]!.id,
    revision: 1,
    sessionID: "owner",
  })
  expect(result.status).toBe("started")
  expect(f.store.plan(result.planID)!.state).toBe("running")
})

test("Architect contact is a machine: enabled cannot unpause and invalid changes are rejected", () => {
  const f = fixture()
  expect(f.store.architectContact()).toMatchObject({ state: "enabled", updatedAt: null })
  expect(() => f.store.setArchitectContact("enabled", "")).toThrow("Invalid Architect contact")
  expect(f.store.setArchitectContact("paused", "Recovery mode")).toMatchObject({
    state: "paused",
    reason: "Recovery mode",
  })
  expect(f.store.setArchitectContact("paused", "Still recovering").state).toBe("paused")
  expect(f.store.setArchitectContact("enabled", "").state).toBe("enabled")
})

test("while Architect contact is paused a missing owner is not replaced, and workers keep running", async () => {
  const f = fixture({ taskFiles: [{ name: "a", path: "a.txt" }] })
  const spy = countArchitectContact(f)
  f.store.setArchitectContact("paused", "Recovery mode")
  await runPlan(f)
  f.sessions.get("owner")!.archived = true
  await drive(f.runtime, 4)
  expect(spy.created).toEqual([])
  expect(f.store.latestTransition(f.receipt.planID, null, "ARCHITECT_ROUTED")).toBeUndefined()
  // The scheduler still dispatches the worker without an Architect.
  expect(f.store.attempts(f.receipt.planID).length).toBeGreaterThan(0)
  f.store.setArchitectContact("enabled", "")
  await drive(f.runtime, 3)
  expect(spy.created.length).toBe(1)
})

test("while Architect contact is paused a cold large Architect is not renewed without new work", async () => {
  const now = 1_700_000_000_000
  const f = fixture({
    delayed: true,
    architectPromptHook: true,
    architectIdleWindowMs: 1_000,
    now: () => now,
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  const spy = countArchitectContact(f)
  f.store.setArchitectContact("paused", "Recovery mode")
  await prepareIdleArchitect(f, now, 1_000)
  await f.runtime.tick()
  expect(f.store.architectRenewalForPlan(f.receipt.planID)).toBeNull()
  expect(spy.created).toEqual([])
  f.store.setArchitectContact("enabled", "")
  await f.runtime.tick()
  expect(f.store.architectRenewalForPlan(f.receipt.planID)).toBeNull()
  expect(spy.created).toEqual([])
})

test("while Architect contact is paused notices stay queued and deliver after unpause", async () => {
  const f = fixture({ taskFiles: [{ name: "a", path: "a.txt" }] })
  f.store.setArchitectContact("paused", "Recovery mode")
  await runPlan(f)
  await drive(f.runtime, 3)
  const queued = f.store.atomic((db) =>
    db.query("SELECT COUNT(*) AS n FROM runner_outbox WHERE state='pending'").get(),
  ) as { n: number }
  expect(queued.n).toBeGreaterThan(0)
  expect(f.notifications).toEqual([])
  f.store.setArchitectContact("enabled", "")
  await drive(f.runtime, 3)
  expect(f.notifications.length).toBeGreaterThan(0)
})

test("a pause set while a tick is delivering still stops the send to the Architect", async () => {
  const f = fixture({ taskFiles: [{ name: "a", path: "a.txt" }] })
  await runPlan(f)
  const read = f.host.outcomeInbox!
  let paused = false
  f.host.outcomeInbox = async (id) => {
    // The operator pauses after the tick began delivering, before the notice is sent.
    if (!paused) {
      paused = true
      f.store.setArchitectContact("paused", "Recovery mode")
    }
    return read(id)
  }
  await drive(f.runtime, 4)
  expect(paused).toBe(true)
  expect(f.notifications).toEqual([])
})

test("repeated outcomes for one Architect yield one inbox item that states every plan's latest outcome", async () => {
  const f = fixture()
  const { ids, emit, deliver } = architectBacklog(f, 5)
  for (const id of ids) emit(id, { status: "blocked", reason: `first-${id}` })
  await deliver()
  expect(f.inbox.get("owner")).toHaveLength(1)
  expect(f.notifications).toHaveLength(1)
  for (const id of ids) expect(f.notifications[0]!.text).toContain(id)

  // A later outcome for one plan replaces the queued notice instead of joining it.
  emit(ids[2]!, { status: "blocked", reason: "second-backlog-2" })
  await deliver()
  const queued = f.inbox.get("owner")!
  expect(queued).toHaveLength(1)
  expect(f.notifications).toHaveLength(2)
  const text = f.notifications[1]!.text
  for (const id of ids) expect(text).toContain(id)
  expect(text).toContain("second-backlog-2")
  expect(text).not.toContain("first-backlog-2")
  expect(text).toContain("first-backlog-0")
  expect(queued[0]!.id).toBe(f.notifications[1]!.id)
  expect(f.events.filter((event) => event.startsWith("cancel:"))).toEqual([
    `cancel:${f.notifications[0]!.id}`,
  ])
  expect(outboxStates(f).filter((row) => row.state === "pending")).toEqual([])
})

test("a notice consumed before the next outcome is not cancelled or repeated", async () => {
  const f = fixture()
  const { ids, emit, deliver } = architectBacklog(f, 2)
  emit(ids[0]!, { status: "blocked", reason: "one" })
  await deliver()
  f.inbox.set("owner", [])
  emit(ids[1]!, { status: "blocked", reason: "two" })
  await deliver()
  expect(f.events.filter((event) => event.startsWith("cancel:"))).toEqual([])
  expect(f.inbox.get("owner")).toHaveLength(1)
  expect(f.notifications[1]!.text).toContain("two")
  expect(f.notifications[1]!.text).not.toContain("one")
})

test("unpausing a backlog of notices for one Architect delivers one", async () => {
  const f = fixture()
  const { ids, emit, deliver } = architectBacklog(f, 12)
  f.store.setArchitectContact("paused", "Recovery mode")
  for (const id of ids) emit(id, { status: "blocked", reason: `held-${id}` })
  await deliver()
  expect(f.notifications).toEqual([])
  expect(outboxStates(f).find((row) => row.state === "pending")!.n).toBeGreaterThanOrEqual(12)
  f.store.setArchitectContact("enabled", "")
  await deliver()
  expect(f.notifications).toHaveLength(1)
  expect(f.inbox.get("owner")).toHaveLength(1)
  for (const id of ids) expect(f.notifications[0]!.text).toContain(id)
  expect(outboxStates(f).find((row) => row.state === "pending")).toBeUndefined()
  // Nothing is left to deliver on the next pass.
  await deliver()
  expect(f.notifications).toHaveLength(1)
})

test("a failed send leaves the notices pending and the next pass sends one", async () => {
  const f = fixture()
  const { ids, emit, deliver } = architectBacklog(f, 3)
  for (const id of ids) emit(id, { status: "blocked", reason: id })
  const notify = f.host.notify
  f.host.notify = async () => {
    throw new Error("native inbox unavailable")
  }
  await deliver()
  expect(f.inbox.get("owner") ?? []).toHaveLength(0)
  f.host.notify = notify
  await deliver()
  expect(f.inbox.get("owner")).toHaveLength(1)
  expect(outboxStates(f).find((row) => row.state === "pending")).toBeUndefined()
})

test("changes to the Architect inbox emit no notice about notices or the journal", async () => {
  const f = fixture()
  f.inbox.set("owner", [
    { id: "msg_user_1", type: "user", delivery: "queue" },
    {
      id: "msg_notice",
      type: "synthetic",
      delivery: "queue",
      metadata: { lazersKind: "runner-outcome", lazersOutboxID: "some-notice" },
    },
  ])
  await f.runtime.tick()
  await f.runtime.tick()
  const notices = f.store.atomic((db) =>
    db
      .query<{ status: string }, []>(
        "SELECT json_extract(payload,'$.status') AS status FROM runner_outbox",
      )
      .all(),
  )
  expect(notices.some((row) => String(row.status).startsWith("architect-source"))).toBe(false)
})

test("real outcomes still reach the Architect, once, with the action to take", async () => {
  const f = fixture({ taskFiles: [{ name: "a", path: "a.txt" }] })
  await runPlan(f)
  await drive(f.runtime, 8)
  const notices = f.notifications.filter((notice) => notice.sessionID === "owner")
  expect(notices.length).toBeGreaterThan(0)
  expect(f.inbox.get("owner")!.length).toBeLessThanOrEqual(1)
  expect(notices.at(-1)!.text).toContain("LAZERS outcome")
  expect(notices.at(-1)!.text).toContain(f.receipt.planID)
})

test("migration retires source-change notices unsent and collapses the old outbox states", () => {
  const f = fixture()
  f.store.atomic((db) => {
    const insert = db.query(
      "INSERT INTO runner_outbox(id,plan_id,session_id,message_id,payload,state,resume) VALUES(?,?,?,?,?,?,0)",
    )
    for (const [index, state] of [
      "pending",
      "sending",
      "uncertain",
      "admitted",
      "consumed",
    ].entries())
      insert.run(
        `legacy-${index}`,
        f.receipt.planID,
        "owner",
        `msg_legacy_${index}`,
        JSON.stringify({ status: "architect-source-change", version: index }),
        state,
      )
    for (const [index, state] of ["sending", "unknown", "reconciling"].entries())
      insert.run(
        `kept-${index}`,
        f.receipt.planID,
        "owner",
        `msg_kept_${index}`,
        JSON.stringify({ status: "blocked", version: index }),
        state,
      )
    retireOutboxLifecycle(db)
  })
  const state = (id: string) =>
    f.store.atomic(
      (db) =>
        db.query<{ state: string }, [string]>("SELECT state FROM runner_outbox WHERE id=?").get(id)!
          .state,
    )
  expect(["legacy-0", "legacy-1", "legacy-2"].map(state)).toEqual([
    "superseded",
    "superseded",
    "superseded",
  ])
  expect(["legacy-3", "legacy-4"].map(state)).toEqual(["delivered", "delivered"])
  expect(["kept-0", "kept-1", "kept-2"].map(state)).toEqual(["pending", "delivered", "delivered"])
})

test("queued outcomes follow an archived Architect to its replacement as one notice", async () => {
  const f = fixture({
    fail: true,
    shared: true,
    commit: true,
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  f.store.setArchitectContact("paused", "Recovery mode")
  await runPlan(f)
  await drive(f.runtime, 4)
  expect(f.store.outboxForDelivery().length).toBeGreaterThan(0)
  f.sessions.get("owner")!.archived = true
  f.store.setArchitectContact("enabled", "")
  await drive(f.runtime, 4)
  const owner = f.store.plan(f.receipt.planID)!.owner
  expect(owner).not.toBe("owner")
  expect(f.inbox.get("owner") ?? []).toHaveLength(0)
  expect(f.inbox.get(owner)).toHaveLength(1)
  expect(f.store.outboxForDelivery()).toEqual([])
  const rows = f.store.detail(f.receipt.planID).delivery as { session_id: string }[]
  expect(rows.every((row) => row.session_id === owner)).toBe(true)
})

test("an unread bound review handoff survives owner movement and runtime restart", async () => {
  const acceptanceFile = "inherited-task-acceptance.ts"
  const f = fixture({
    commit: true,
    taskFiles: [{ name: "a", path: "a.txt" }],
    fallowReviewRun: async () =>
      reviewOf(
        fallowFinding(acceptanceFile, 12, {
          attribution: "inherited",
        }),
      ),
  })
  const { plan } = await acceptPlan(f, f.receipt.planID)
  expect(f.notifications.some((notice) => notice.text.includes(acceptanceFile))).toBe(true)
  includeArtifact(f, plan.artifact!)
  f.auditor.report = (report) => ({
    ...report,
    findings: [
      {
        id: "bound-finding",
        severity: "medium",
        summary: "The bound review finding was recorded.",
        disposition: "fixed",
      },
    ],
  })
  const backlog = architectBacklog(f, 1)
  const review = await acceptIntegrationReview(f, { planID: plan.id, taskID: f.tasks[0]!.id })
  handOverPlan(f, plan.id)
  f.sessions.get("owner")!.busy = true

  const restarted = reopenRuntime(f)
  expect(await deliverPendingOutcomes(restarted)).toBe(false)
  const first = f.notifications.find(
    (notice) => notice.sessionID === "owner" && notice.text.includes(review.id),
  )
  expect(first?.text).toContain("The bound review finding was recorded.")
  expect(first?.text).not.toContain(acceptanceFile)
  expect(first?.text).not.toContain('"reviewableTasks"')
  expect(f.inbox.get("owner")).toHaveLength(1)

  backlog.emit(backlog.ids[0]!, { status: "blocked", reason: "An unrelated plan needs attention." })
  expect(await deliverPendingOutcomes(restarted)).toBe(false)
  expect(f.inbox.get("owner")).toHaveLength(1)
  const replacement = f.notifications.filter((notice) => notice.sessionID === "owner").at(-1)
  expect(replacement?.text).toContain(review.id)
  expect(replacement?.text).toContain("The bound review finding was recorded.")
  expect(replacement?.text).toContain("An unrelated plan needs attention.")
  expect(replacement?.text).not.toContain(acceptanceFile)
  expect(replacement?.text).not.toContain("LAZERS task handoff")
  expect(f.events.filter((event) => event.startsWith("cancel:"))).toHaveLength(2)
})

test("replacing an unread rejected review cannot deliver the next Architect's report", async () => {
  const f = fixture({ commit: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  const { plan } = await acceptPlan(f, f.receipt.planID)
  const taskID = f.tasks[0]!.id
  includeArtifact(f, plan.artifact!)
  const backlog = architectBacklog(f, 1)
  const first = await acceptIntegrationReview(f, { planID: plan.id, taskID })
  f.sessions.get("owner")!.busy = true
  await deliverPendingOutcomes(f)
  const original = f.notifications.at(-1)!
  expect(original.text).toContain(first.id)
  const originalRow = f.store.outboxRowByMessage("owner", original.id)!
  const control = await registeredIntegrationReview(f.runtime)
  const nativeNotify = f.host.notify
  const initialCount = f.notifications.length
  f.host.notify = async (input, beforeSubmit) => {
    await control.execute({
      action: "reject",
      reviewID: first.id,
      requestID: "reject-unread-review",
      reason: "The next Architect will stage a fresh review.",
    })
    return nativeNotify(input, beforeSubmit)
  }
  backlog.emit(backlog.ids[0]!, { status: "blocked", reason: "An unrelated plan needs attention." })
  expect(await deliverPendingOutcomes(f)).toBe(true)
  expect(f.notifications).toHaveLength(initialCount)
  f.host.notify = nativeNotify
  handOverPlan(f, plan.id)
  f.auditor.report = (report) => ({
    ...report,
    concerns: ["This is the next Architect's report."],
  })
  const second = await acceptIntegrationReview(f, { planID: plan.id, taskID })
  f.store.updatePlanOwner(plan.id, "owner-2", "owner")
  const notify = f.host.notify
  f.host.notify = async (input) => {
    if (input.sessionID === "owner-2") throw new Error("The bound inbox is temporarily unavailable")
    return notify(input)
  }
  backlog.emit(backlog.ids[0]!, { status: "blocked", reason: "An unrelated plan needs attention." })
  expect(await deliverPendingOutcomes(f)).toBe(true)
  expect(f.inbox.get("owner")).toHaveLength(1)
  const replacement = f.notifications.at(-1)!
  expect(replacement.text).toContain("An unrelated plan needs attention.")
  expect(replacement.text).not.toContain(first.id)
  expect(replacement.text).not.toContain(second.id)
  expect(replacement.text).not.toContain("This is the next Architect's report.")
  const carrier = f.store.outboxRowByMessage("owner", replacement.id)!
  expect(f.store.coalescedOutboxIDs(carrier.id)).not.toContain(originalRow.id)

  f.host.notify = notify
  expect(await deliverPendingOutcomes(f)).toBe(false)
  expect(f.notifications.at(-1)).toMatchObject({ sessionID: "owner-2" })
  expect(f.notifications.at(-1)?.text).toContain("This is the next Architect's report.")
})

test("an interrupted worker resumes without an Architect command", async () => {
  const f = fixture({
    autoResume: true,
    delayed: true,
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  await runPlan(f)
  await f.runtime.tick()
  const planID = f.receipt.planID
  const attempt = f.store.attempts(planID)[0]!
  const worker = f.sessions.get(attempt.session_id)!
  worker.busy = false
  worker.outcome = "interrupted"
  worker.turn = { inputID: attempt.message_id, state: "interrupted" }
  await f.runtime.tick()
  expect(transitions(f, planID, "WORKER_AUTO_RESUME_ATTEMPTED")).toHaveLength(1)
  expect(f.store.latestTransition(planID, attempt.task_id, "WORKER_AUTO_RESUMED")).toMatchObject({
    attemptID: attempt.id,
  })
  expect(transitions(f, planID, "WORKER_AUTO_RESUME_REFUSED")).toHaveLength(0)
  // The same worker continues; the plan is not left waiting for an explicit command.
  expect(f.store.plan(planID)!.state).toBe("running")
  expect(f.store.attempts(planID)[0]).toMatchObject({
    id: attempt.id,
    session_id: attempt.session_id,
  })
  await f.runtime.tick()
  expect(f.store.attempts(planID)[0]!.state).toBe("running")
})

test("a completed turn that races an interruption marker settles without a duplicate prompt", async () => {
  const f = fixture({
    autoResume: true,
    delayed: true,
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  await runPlan(f)
  await f.runtime.tick()
  const planID = f.receipt.planID
  const attempt = f.store.attempts(planID)[0]!
  const worker = f.sessions.get(attempt.session_id)!
  worker.busy = false
  worker.outcome = "interrupted"
  worker.turn = { inputID: attempt.message_id, state: "interrupted" }

  const originalSession = f.host.session
  let reads = 0
  f.host.session = async (sessionID, options) => {
    const current = await originalSession(sessionID, options)
    if (sessionID !== attempt.session_id || !current) return current
    reads++
    if (reads <= 2) return current
    return {
      ...current,
      outcome: "succeeded",
      turn: { inputID: attempt.message_id, state: "completed" },
    }
  }
  await f.runtime.tick()

  expect(f.store.plan(planID)?.state).toBe("running")
  expect(transitions(f, planID, "WORKER_AUTO_RESUME_ATTEMPTED")).toHaveLength(0)
  expect(f.store.latestTransition(planID, attempt.task_id, "WORKER_AUTO_RESUMED")).toMatchObject({
    attemptID: attempt.id,
    status: "already-settled",
  })
  expect(
    f.store.latestTransition(planID, attempt.task_id, "WORKER_AUTO_RESUME_REFUSED"),
  ).toBeUndefined()
})

// Live LZ-216: three "resumed" rows were recorded while every resume command was refused and the
// error was lost. A refused resume says so, carries the host's reason to the hold, and stays bounded.
test("a refused automatic resume is recorded as refused with its reason, never as resumed", async () => {
  const f = fixture({
    autoResume: true,
    delayed: true,
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  await runPlan(f)
  await f.runtime.tick()
  const planID = f.receipt.planID
  const attempt = f.store.attempts(planID)[0]!
  const worker = f.sessions.get(attempt.session_id)!
  worker.busy = false
  worker.outcome = "interrupted"
  // The shape the pre-fix adapter reported: an interrupted outcome over a "completed" turn.
  worker.turn = { inputID: attempt.message_id, state: "completed" }
  for (let tick = 0; tick < 8; tick++) await f.runtime.tick()
  expect(transitions(f, planID, "WORKER_AUTO_RESUMED")).toHaveLength(0)
  expect(transitions(f, planID, "WORKER_AUTO_RESUME_ATTEMPTED")).toHaveLength(3)
  const refused = transitions(f, planID, "WORKER_AUTO_RESUME_REFUSED").map(
    (row) => JSON.parse(row.payload) as { attemptID: string; error: string },
  )
  expect(refused).toHaveLength(3)
  expect(refused[0]).toMatchObject({
    attemptID: attempt.id,
    error: "Terminal worker outcome does not match the current assigned input lineage",
  })
  const plan = f.store.plan(planID)!
  expect(plan.state).toBe("blocked")
  expect(plan.reason).toBe(
    "Worker execution was interrupted; automatic resume was refused: Terminal worker outcome does not match the current assigned input lineage",
  )
  // Past the bound the hold is stable: no new resume, no re-hold per tick.
  const holds = transitions(f, planID, "BLOCKED").length
  for (let tick = 0; tick < 4; tick++) await f.runtime.tick()
  expect(transitions(f, planID, "BLOCKED")).toHaveLength(holds)
  expect(transitions(f, planID, "WORKER_AUTO_RESUME_ATTEMPTED")).toHaveLength(3)
  // The Architect's notice carries the same reason.
  expect(
    f.store
      .outboxForDelivery()
      .concat(f.notifications.map((n) => ({ payload: n.text }) as never))
      .some((row: { payload: string }) => row.payload.includes("automatic resume was refused")),
  ).toBe(true)
})

test("a worker that went idle without answering its input fails the attempt instead of holding", async () => {
  const f = fixture({ delayed: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  await runPlan(f)
  await f.runtime.tick()
  const planID = f.receipt.planID
  const attempt = f.store.attempts(planID)[0]!
  const worker = f.sessions.get(attempt.session_id)!
  worker.busy = false
  worker.outcome = "succeeded"
  worker.turn = { inputID: attempt.message_id, state: "interrupted" }
  await f.runtime.tick()
  const reason = f.store.plan(planID)!.reason ?? ""
  expect(reason).not.toContain("does not match a completed response")
  expect(f.store.attempts(planID)[0]!.state).toBe("failed")
})

test("an unreadable Architect inbox does not hold the notice back and is recorded on the plan", async () => {
  const f = fixture()
  const { ids, emit, deliver } = architectBacklog(f, 2)
  f.host.outcomeInbox = async () => {
    throw new Error("404 session inbox not found")
  }
  for (const id of ids) emit(id, { status: "blocked", reason: id })
  expect(await deliver()).toBe(false)
  expect(f.notifications).toHaveLength(1)
  expect(outboxStates(f).find((row) => row.state === "pending")).toBeUndefined()
  expect(transitions(f, ids[0]!, "OUTCOME_INBOX_UNREADABLE")).toHaveLength(1)
  expect(transitions(f, ids[1]!, "OUTCOME_INBOX_UNREADABLE")).toHaveLength(1)
})

test("a send that fails stays pending, is recorded once, and asks to be retried", async () => {
  const f = fixture()
  const { ids, emit, deliver } = architectBacklog(f, 1)
  emit(ids[0]!, { status: "blocked", reason: "x" })
  f.host.notify = async () => {
    throw new Error("native inbox unavailable")
  }
  f.host.outcomeInbox = async () => {
    throw new Error("404 session inbox not found")
  }
  expect(await deliver()).toBe(true)
  expect(await deliver()).toBe(true)
  expect(outboxStates(f).find((row) => row.state === "pending")!.n).toBe(1)
  expect(transitions(f, ids[0]!, "OUTCOME_DELIVERY_FAILED")).toHaveLength(1)
})

test("an admitted notice is delivered when inbox re-observation fails but its transcript is exact", async () => {
  const f = fixture()
  const { ids, emit, deliver } = architectBacklog(f, 1)
  const notify = f.host.notify
  const inbox = f.host.outcomeInbox!
  let admitted = false
  f.host.notify = async (input) => {
    await notify(input)
    admitted = true
    f.sessions.get(input.sessionID)!.messages.push({
      id: input.id,
      type: "synthetic",
      metadata: input.metadata,
      text: "",
    })
    throw new Error("native response lost")
  }
  f.host.outcomeInbox = async (sessionID) => {
    if (admitted) throw new Error("404 session inbox not found")
    return inbox(sessionID)
  }
  emit(ids[0]!, { status: "blocked", reason: "x" })

  expect(await deliver()).toBe(false)
  expect(f.notifications).toHaveLength(1)
  expect(outboxStates(f).find((row) => row.state === "pending")).toBeUndefined()
  expect(transitions(f, ids[0]!, "OUTCOME_DELIVERY_FAILED")).toHaveLength(0)
})

test("a consumed batch covers exactly its original notices after restart and reassignment", async () => {
  const f = fixture()
  const { ids, emit, deliver } = architectBacklog(f, 3)
  const [first, second, third] = ids as [string, string, string]
  handOverPlan(f, first)
  for (const id of ids) emit(id, { status: "blocked", reason: id })
  const notify = f.host.notify
  const inbox = f.host.outcomeInbox!
  let admitted = false
  f.host.notify = async (input) => {
    if (input.sessionID === "owner") {
      await notify(input)
      admitted = true
    }
    throw new Error("Transport disconnected")
  }
  f.host.outcomeInbox = async (id) => {
    if (admitted && id === "owner") throw new Error("Offline")
    return inbox(id)
  }
  expect(await deliver()).toBe(true)
  const batch = f.inbox.get("owner")![0]!
  const member = f.store.outboxForDelivery().find((row) => row.plan_id === second)!
  const carrier = f.store.outboxForDelivery().find((row) => row.message_id === batch.id)!
  f.sessions
    .get("owner")!
    .messages.push({ id: batch.id, type: "synthetic", metadata: batch.metadata, text: "" })
  f.inbox.delete("owner")
  f.store.updatePlanOwner(first, "owner-2", "owner")
  const reopened = reopenRuntime(f)
  f.host.notify = notify
  f.host.outcomeInbox = inbox
  expect(await deliverPendingOutcomes(reopened)).toBe(true)
  expect(reopened.store.outboxForDelivery().map((row) => row.plan_id)).toEqual([first])
  expect(reopened.store.outboxReceipts(member.id).at(-1)).toEqual({
    kind: "merged-into-notice",
    byOutboxID: carrier.id,
  })
  await deliverPendingOutcomes(reopened)
  expect(f.notifications.map((row) => row.sessionID)).toEqual(["owner", "owner"])
  expect(f.notifications[0]!.text).toContain(second)
  expect(f.notifications[0]!.text).toContain(third)
  expect(f.notifications[0]!.text).not.toContain(first)
  expect(f.notifications[1]!.text).toContain(first)
  expect(reopened.store.outboxForDelivery()).toHaveLength(0)
})

test("a transient failure before delivery asks for a retry and preserves the notice", async () => {
  const f = fixture()
  const { ids, emit, deliver } = architectBacklog(f, 1)
  const planID = ids[0]!
  emit(planID, { status: "blocked", reason: "Review the retained work" })
  const session = f.host.session
  f.host.session = async (...args) => {
    if (args[0] === "owner") throw new Error("Transport: ECONNRESET")
    return session(...args)
  }

  expect(await deliver()).toBe(true)
  expect(outboxStates(f).find((row) => row.state === "pending")?.n).toBe(1)
  expect(transitions(f, planID, "PLAN_DELIVERY_FAILED")).toHaveLength(1)
  f.host.session = session
  expect(await deliver()).toBe(false)
  expect(f.notifications).toHaveLength(1)
  expect(outboxStates(f).find((row) => row.state === "pending")).toBeUndefined()
})

test("a plan with no live Architect records the hold and asks to be retried", async () => {
  const f = fixture()
  const { ids, emit, deliver } = architectBacklog(f, 1)
  emit(ids[0]!, { status: "blocked", reason: "x" })
  f.sessions.get("owner")!.archived = true
  f.host.createArchitect = async () => {
    throw new Error("cannot create an Architect")
  }
  expect(await deliver()).toBe(true)
  expect(outboxStates(f).find((row) => row.state === "pending")!.n).toBe(1)
  expect(transitions(f, ids[0]!, "OUTCOME_NO_ARCHITECT")).toHaveLength(1)
})

test("an owner change cancels this ledger's queued notice in the old session and leaves others", async () => {
  const f = fixture()
  const { ids, emit, deliver } = architectBacklog(f, 1)
  emit(ids[0]!, { status: "blocked", reason: "first" })
  await deliver()
  const first = f.inbox.get("owner")![0]!
  f.inbox.get("owner")!.push(
    { id: "msg_user", type: "user", delivery: "queue" },
    {
      id: "msg_lookalike",
      type: "synthetic",
      delivery: "queue",
      metadata: { ...first.metadata, lazersMessageID: "msg_lookalike", lazersOutboxID: "none" },
    },
  )
  handOverPlan(f, ids[0]!)
  emit(ids[0]!, { status: "blocked", reason: "second" })
  await deliver()
  expect(f.inbox.get("owner")!.map((entry) => entry.id)).toEqual(["msg_user", "msg_lookalike"])
  expect(f.inbox.get("owner-2")).toHaveLength(1)
  const cleaned = (f.store.detail(ids[0]!).delivery as { receipt: string | null }[]).filter((row) =>
    row.receipt?.includes("retired-session-cleaned"),
  )
  expect(cleaned).toHaveLength(1)
  // Cleaned once: a later delivery does not list or cancel again.
  const cancels = f.events.filter((event) => event.startsWith("cancel:")).length
  emit(ids[0]!, { status: "blocked", reason: "third" })
  await deliver()
  expect(f.events.filter((event) => event.startsWith("cancel:")).length).toBe(cancels + 1)
})

test("an unreadable old inbox is recorded once and never blocks the new owner", async () => {
  const f = fixture()
  const { ids, emit, deliver } = architectBacklog(f, 1)
  emit(ids[0]!, { status: "blocked", reason: "first" })
  await deliver()
  handOverPlan(f, ids[0]!)
  const read = f.host.outcomeInbox!
  f.host.outcomeInbox = async (id) => {
    if (id === "owner") throw new Error("404 session inbox not found")
    return read(id)
  }
  emit(ids[0]!, { status: "blocked", reason: "second" })
  expect(await deliver()).toBe(false)
  expect(f.inbox.get("owner-2")).toHaveLength(1)
  expect(transitions(f, ids[0]!, "OUTCOME_OLD_INBOX_UNREADABLE")).toHaveLength(1)
  emit(ids[0]!, { status: "blocked", reason: "third" })
  await deliver()
  expect(transitions(f, ids[0]!, "OUTCOME_OLD_INBOX_UNREADABLE")).toHaveLength(1)
  expect(f.inbox.get("owner-2")).toHaveLength(1)
})

test("each unread landing survives replacement in the same plan until the Architect consumes it", async () => {
  const f = fixture()
  const { ids, emit, deliver } = architectBacklog(f, 1)
  const planID = ids[0]!
  const assertLandings = () => {
    const text = f.notifications.at(-1)!.text
    expect(f.inbox.get("owner")).toHaveLength(1)
    for (const number of [105, 106]) {
      expect(text).toContain(`landing-${number}`)
      expect(text).toContain(`https://github.com/acme/demo/pull/${number}`)
    }
  }
  for (const number of [105, 106]) {
    emit(planID, {
      status: "pr-merged",
      taskID: `landing-${number}`,
      pullRequestURL: `https://github.com/acme/demo/pull/${number}`,
    })
    await deliver()
  }
  assertLandings()
  const first = f.inbox.get("owner")![0]!
  expect(first.metadata?.lazersOutboxIDs).toHaveLength(2)
  emit(planID, { status: "blocked", reason: "Another duty" })
  await deliverPendingOutcomes(reopenRuntime(f))
  assertLandings()
  const replacement = f.inbox.get("owner")!.shift()!
  f.sessions.get("owner")!.messages.push({
    id: replacement.id,
    type: "synthetic",
    metadata: replacement.metadata,
    text: "",
  })
  emit(planID, { status: "blocked", reason: "After consumption" })
  await deliverPendingOutcomes(reopenRuntime(f))
  expect(f.notifications.at(-1)!.text).not.toContain("landing-105")
  expect(f.notifications.at(-1)!.text).not.toContain("landing-106")
  emit(planID, { status: "pr-merged", taskID: "landing-107" })
  await deliverPendingOutcomes(reopenRuntime(f))
  expect(f.notifications.at(-1)!.text).toContain("landing-107")
  f.store.atomic((db) =>
    db.query("UPDATE runner_plans SET state='integrated' WHERE id=?").run(planID),
  )
  emit(planID, { status: "integrated", reason: "All landing work has completed" })
  await deliverPendingOutcomes(reopenRuntime(f))
  expect(f.inbox.get("owner")).toHaveLength(1)
  expect(f.notifications.at(-1)!.text).not.toContain("landing-107")
})

test.each(["pause", "transfer"] as const)(
  "a %s during native lookup prevents admission to the original Architect",
  async (change) => {
    const f = fixture()
    const { ids, emit, deliver } = architectBacklog(f, 1)
    const planID = ids[0]!
    const notify = f.host.notify
    f.host.notify = async (input, beforeSubmit) => {
      if (change === "pause") f.store.setArchitectContact("paused", "Stop contact now")
      else handOverPlan(f, planID)
      beforeSubmit?.()
      await notify(input)
    }
    emit(planID, { status: "pr-merged", taskID: "landing-105" })
    await deliver()
    expect(f.notifications).toHaveLength(0)
    expect(f.store.outboxForDelivery()).toHaveLength(1)
    f.host.notify = notify
    if (change === "pause") f.store.setArchitectContact("enabled", "")
    await deliver()
    expect(f.notifications.map((item) => item.sessionID)).toEqual([
      change === "pause" ? "owner" : "owner-2",
    ])
  },
)
