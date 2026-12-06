import { expect, test } from "bun:test"
import {
  ARCHITECT,
  HOUR,
  architect,
  collect,
  detector,
  fixture,
  runningTask,
  useRecoveryFixtureCleanup,
} from "../runner/recovery-bundle.fixture.ts"
import type { SteerWorkerInput } from "../runner/host.ts"
import { RECOVERY_REPRAISE_MS, recoveryBundleText } from "../runner/recovery-bundle.ts"
import { classifyPlans } from "../retention/retention.ts"
import { readRecoveryBrief, renderRecoveryBrief } from "./brief.ts"
import { checkConcernID, healthConcernID } from "./concern-id.ts"
import { deliverCheckpoint } from "./checkpoint-delivery.ts"
import { correctionOutcome, readCheckpoints } from "./corrections.ts"
import { readCheckLedger } from "./check-ledger.ts"
import { DETECTOR_ACTOR, DETECTOR_THRESHOLDS, RecoveryDetector, openConcerns } from "./detector.ts"
import { HandoffStore } from "./handoff/store.ts"
import { WorkerAccounts } from "./worker-accounts.ts"

useRecoveryFixtureCleanup()

const MINUTE = 60_000
const CHECK = "bun test src/a.test.ts"
const KEY = JSON.stringify([CHECK, "."])
const WORKER_AGENT = "lazers-implementor"
type F = ReturnType<typeof fixture>
type Task = ReturnType<typeof runningTask>

/** A running task whose worker is an admitted implementor. */
function workerTask(f: F, rounds = 1): Task {
  const task = runningTask(f, rounds)
  f.store.atomic((db) =>
    db
      .query("UPDATE runner_attempts SET policy=?,started_at=? WHERE id=?")
      .run(JSON.stringify({ agent: WORKER_AGENT }), Date.now() - 10 * HOUR, task.attemptID),
  )
  return task
}

function transition(
  f: F,
  task: Pick<Task, "planID"> & { taskID: string | null },
  event: string,
  at: number,
  payload: object = {},
) {
  f.store.atomic((db) =>
    db
      .query(
        "INSERT INTO runner_transitions(plan_id,task_id,version,event,payload,created_at) VALUES(?,?,1,?,?,?)",
      )
      .run(task.planID, task.taskID, event, JSON.stringify(payload), at),
  )
}

function progress(
  f: F,
  task: Task,
  at: number,
  payload: object,
  attemptID: string = task.attemptID,
) {
  const id = crypto.randomUUID()
  f.store.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_progress(project_directory,project_id,plan_id,task_id,attempt_id,session_id,at,source,sources_json,kind,event_ids_json,call_id,dedupe_key,payload)
         VALUES(?,?,?,?,?,?,?,'t','[]','tool','[]',?,?,?)`,
      )
      .run(
        f.root,
        "project",
        task.planID,
        task.taskID,
        attemptID,
        `worker-${attemptID}`,
        at,
        id,
        id,
        JSON.stringify(payload),
      ),
  )
}

/** One recorded run of a command: the shell tool succeeds whatever its exit. */
const run = (
  f: F,
  task: Task,
  at: number,
  exit: number,
  options: { output?: string; command?: string; end?: number; attemptID?: string } = {},
) =>
  progress(
    f,
    task,
    at,
    {
      tool: "shell",
      status: "succeeded",
      content: options.output ?? "",
      command: { text: options.command ?? CHECK, workdir: ".", exit, status: "completed" },
      timing: { endpoints: { calledAt: { at }, completedAt: { at: options.end ?? at + 1000 } } },
    },
    options.attemptID,
  )
const edit = (f: F, task: Task, at: number) =>
  progress(f, task, at, {
    tool: "patch",
    status: "succeeded",
    fileTargets: { operation: "patch", paths: ["src/a.ts"] },
    timing: { endpoints: { calledAt: { at } } },
  })

/** A host whose steered messages are recorded and whose transcript the test controls. */
function accounts(f: F) {
  const steered: SteerWorkerInput[] = []
  const transcript = new Map<string, { seen?: { messageID: string; at: number } }>()
  const errors: [string, string][] = []
  const behavior: { fail?: (input: SteerWorkerInput) => void } = {}
  f.host.steerWorker = async (input) => {
    input.confirm?.()
    steered.push(input)
    behavior.fail?.(input)
  }
  f.host.steeredMessage = async (_session, messageID) => transcript.get(messageID)
  const handoff = new HandoffStore(f.repository)
  const make = () =>
    new WorkerAccounts({
      store: f.store,
      handoff: new HandoffStore(f.repository),
      host: f.host,
      onError: (_planID, taskID, error) => void errors.push([taskID, String(error)]),
    })
  return { steered, transcript, errors, behavior, handoff, make, service: make() }
}

const respond = (handoff: HandoffStore, requestID: string, task: Task, at = crypto.randomUUID()) =>
  handoff.recordCheckpointResponse(
    {
      requestID,
      responseID: `call-${at}`,
      completed: "Parser done",
      attempted: ["Rewrote the tokenizer; the same test fails"],
      currentBlockers: ["The fixture is stale"],
      nextApproach: "Regenerate the fixture",
      evidence: [],
    },
    { sessionID: `worker-${task.attemptID}`, agent: WORKER_AGENT, role: "worker" },
    `call-${at}`,
  )

/** An Architect correction naming the check, sent and seen at `seenAt`. */
function correction(
  f: F,
  task: Task,
  seenAt: number | null,
  options: { requestID?: string; intent?: "status" | "correction"; check?: boolean } = {},
) {
  const handoff = new HandoffStore(f.repository)
  const concern = f.store
    .read((db) => openConcerns(db, f.root, { taskID: task.taskID, healthChecks: true }))
    .at(0)!
  const requestID = options.requestID ?? "correction-1"
  const receipt = handoff.prepareCheckpoint(
    {
      requestID,
      attemptID: task.attemptID,
      concernID: concern.concernID,
      evidenceBoundary: concern.boundary,
      guidance: "The fixture is generated; regenerate it instead of editing the parser.",
      ...("intent" in options
        ? options.intent
          ? { intent: options.intent }
          : {}
        : { intent: "correction" }),
      ...(options.check === false ? {} : { check: { command: CHECK } }),
    },
    ARCHITECT,
  )
  if (receipt.status !== "recorded") throw new Error(receipt.status)
  handoff.claimCheckpointDelivery(requestID, ARCHITECT)
  handoff.finishCheckpointDelivery(requestID, receipt.record.messageID, true)
  if (seenAt !== null)
    handoff.recordCheckpointSeen(requestID, { messageID: "msg-step", at: seenAt }, DETECTOR_ACTOR)
  return receipt.record
}

const evaluate = (f: F) => detector(f).evaluate("scheduler", f.reconciler("scheduler").fence)
const fail = (f: F, task: Task, times: number, from = Date.now() - 2 * HOUR, output = "") => {
  for (let n = 0; n < times; n++) run(f, task, from + n * MINUTE, 1, { output })
}
const bundles = (f: F) => f.reconciler("scheduler").bundles
const reconcile = (f: F) => bundles(f).reconcile(f.reconciler("scheduler").fence)
const outcome = (f: F, task: Task) =>
  f.store.read((db) => {
    const checkpoint = readCheckpoints(db, f.root, task.taskID).find(
      (c) => c.command.requestedBy.role === "architect",
    )!
    return correctionOutcome(db, f.root, checkpoint, readCheckLedger(db, f.root, task.taskID)).state
  })

test("a command that keeps failing under a succeeding shell tool raises one concern, across edits and reads", () => {
  const f = fixture()
  const task = workerTask(f)
  const from = Date.now() - 2 * HOUR
  for (let n = 0; n < DETECTOR_THRESHOLDS.checkFailures - 1; n++) {
    run(f, task, from + n * MINUTE, 1)
    edit(f, task, from + n * MINUTE + 1)
  }
  expect(evaluate(f)).toEqual([])
  run(f, task, Date.now() - HOUR, 1)
  expect(evaluate(f)).toEqual([
    { concernID: checkConcernID(task.taskID, KEY), ruleID: "check-recurring", version: 1 },
  ])
  expect(evaluate(f)).toEqual([])
  // Another command's pass resolves nothing; this command's own pass does.
  run(f, task, Date.now() - 50 * MINUTE, 0, { command: "bun test src/b.test.ts" })
  const open = () => f.store.read((db) => openConcerns(db, f.root, { taskID: task.taskID }))
  expect(open()).toHaveLength(1)
  run(f, task, Date.now() - 40 * MINUTE, 0)
  expect(open()).toEqual([])
})

test("a shrinking set of failing tests is progress and raises nothing", () => {
  const f = fixture()
  const task = workerTask(f)
  const names = Array.from({ length: 8 }, (_, n) => `(fail) case ${n}`)
  for (let n = 0; n < 8; n++)
    run(f, task, Date.now() - 2 * HOUR + n * MINUTE, 1, { output: names.slice(n).join("\n") })
  expect(evaluate(f)).toEqual([])
})

test("a struggle asks the working worker once for its account, as the runtime, and waits for nothing", async () => {
  const f = fixture()
  const task = workerTask(f)
  const a = accounts(f)
  fail(f, task, 6)
  evaluate(f)
  await a.service.request()
  expect(a.steered).toHaveLength(1)
  const [sent] = a.steered
  expect(sent).toMatchObject({
    sessionID: `worker-${task.attemptID}`,
    attemptID: task.attemptID,
    directory: f.root,
    agent: WORKER_AGENT,
  })
  expect(sent!.text).toContain("Status request")
  expect(sent!.text).not.toMatch(/stuck|confidence|Architect/i)
  const [stored] = f.store.read((db) => readCheckpoints(db, f.root, task.taskID))
  expect(stored).toMatchObject({
    delivery: "admitted",
    seenAt: null,
    response: null,
    command: { intent: "status", requestedBy: DETECTOR_ACTOR },
  })
  // A later tick, another process, and an escalated version of the concern reuse the request.
  await a.make().request()
  fail(f, task, 6, Date.now() - HOUR)
  expect(evaluate(f)).toMatchObject([{ ruleID: "check-recurring", version: 2 }])
  await a.make().request()
  expect(a.steered).toHaveLength(1)
})

test("an idle, absent or taken-over worker is not asked, and one worker's failure hides no other", async () => {
  const f = fixture()
  const [idle, gone, broken, good] = [workerTask(f), workerTask(f), workerTask(f), workerTask(f)]
  const a = accounts(f)
  for (const task of [idle, gone, broken, good]) fail(f, task, 6)
  evaluate(f)
  f.sessions.get(`worker-${idle.attemptID}`)!.busy = false
  f.sessions.delete(`worker-${gone.attemptID}`)
  f.store.atomic((db) =>
    db.query("UPDATE runner_attempts SET policy='{}' WHERE id=?").run(broken.attemptID),
  )
  await a.service.request()
  expect(a.steered.map((sent) => sent.attemptID)).toEqual([good.attemptID])
  expect(a.errors).toEqual([[broken.taskID, expect.stringContaining("no recorded admitted")]])
  // Every one of them still reaches the Architect, with the recorded facts.
  expect((await collect(f)).map((item) => item.taskID).toSorted()).toEqual(
    [idle, gone, broken, good].map((task) => task.taskID).toSorted(),
  )
  f.sessions.get(`worker-${idle.attemptID}`)!.busy = true
  await a.service.request()
  expect(a.steered.map((sent) => sent.attemptID)).toEqual([good.attemptID, idle.attemptID])
})

test("one task whose rules throw does not keep the others from being evaluated", () => {
  const f = fixture()
  const [bad, good] = [workerTask(f), workerTask(f)]
  fail(f, bad, 6)
  fail(f, good, 6)
  const errors: string[] = []
  const store = new HandoffStore(f.repository)
  const found = new RecoveryDetector({
    store: f.store,
    handoff: {
      recordConcern: (input, caller) => {
        if ((input as { sourceAttemptID: string }).sourceAttemptID === bad.attemptID)
          throw new Error("unreadable record")
        return store.recordConcern(input, caller)
      },
    },
    now: () => f.clock.at,
    onError: (_planID, taskID) => void errors.push(taskID),
  }).evaluate("scheduler", f.reconciler("scheduler").fence)
  expect(found.map((c) => c.concernID)).toEqual([checkConcernID(good.taskID, KEY)])
  expect(errors).toEqual([bad.taskID])
})

test("the runtime may ask for an account and nothing else, and sends only its own requests", () => {
  const f = fixture()
  const task = workerTask(f)
  fail(f, task, 6)
  evaluate(f)
  const handoff = new HandoffStore(f.repository)
  const concern = f.store.read((db) => openConcerns(db, f.root))[0]!
  const input = {
    requestID: "r",
    attemptID: task.attemptID,
    concernID: concern.concernID,
    evidenceBoundary: concern.boundary,
  }
  for (const intent of [undefined, "correction"] as const)
    expect(() =>
      handoff.prepareCheckpoint({ ...input, ...(intent ? { intent } : {}) }, DETECTOR_ACTOR),
    ).toThrow("Only the current Architect")
  handoff.prepareCheckpoint({ ...input, requestID: "mine", intent: "correction" }, ARCHITECT)
  expect(() => handoff.claimCheckpointDelivery("mine", DETECTOR_ACTOR)).toThrow()
  expect(() =>
    handoff.claimCheckpointDelivery("mine", { ...ARCHITECT, sessionID: "architect-2" }),
  ).toThrow("not the current owner")
  expect(() => handoff.recordCheckpointSeen("mine", { messageID: "m", at: 1 }, ARCHITECT)).toThrow(
    "Only the runtime",
  )
  // The intent and the check are part of what a requestID identifies.
  expect(
    handoff.prepareCheckpoint({ ...input, requestID: "mine", intent: "status" }, ARCHITECT).status,
  ).toBe("conflict")
  expect(
    handoff.prepareCheckpoint(
      { ...input, requestID: "mine", intent: "correction", check: { command: CHECK } },
      ARCHITECT,
    ).status,
  ).toBe("conflict")
})

test("a plan that changes hands or a worker that is replaced between claim and send is not steered", async () => {
  const f = fixture()
  const task = workerTask(f)
  fail(f, task, 6)
  evaluate(f)
  const concern = f.store.read((db) => openConcerns(db, f.root))[0]!
  const handoff = new HandoffStore(f.repository)
  const send = async (requestID: string, race: () => void) => {
    handoff.prepareCheckpoint(
      {
        requestID,
        attemptID: task.attemptID,
        concernID: concern.concernID,
        evidenceBoundary: concern.boundary,
        intent: "correction",
      },
      ARCHITECT,
    )
    let sent = 0
    const state = await deliverCheckpoint(
      handoff,
      async (input) => {
        race()
        input.confirm!()
        sent++
      },
      requestID,
      ARCHITECT,
    )
    return { sent, delivery: state?.delivery }
  }
  const owner = (id: string) =>
    f.store.atomic((db) =>
      db.query("UPDATE runner_plans SET owner=? WHERE id=?").run(id, task.planID),
    )
  expect(await send("owner-race", () => owner("architect-2"))).toMatchObject({
    sent: 0,
    delivery: { status: "unknown", detail: expect.stringContaining("not the current owner") },
  })
  owner("architect-1")
  expect(
    await send("worker-race", () =>
      f.store.atomic((db) =>
        db.query("UPDATE runner_attempts SET state='verifying' WHERE id=?").run(task.attemptID),
      ),
    ),
  ).toMatchObject({ sent: 0, delivery: { status: "unknown" } })
})

test("a lost send stays unknown across a reload, is never resent, and the transcript settles it", async () => {
  const f = fixture()
  const task = workerTask(f)
  const a = accounts(f)
  fail(f, task, 6)
  evaluate(f)
  a.behavior.fail = () => {
    throw new Error("reply lost")
  }
  await a.service.request()
  const state = () => f.store.read((db) => readCheckpoints(db, f.root, task.taskID))[0]!
  expect(state()).toMatchObject({ delivery: "unknown", seenAt: null })
  delete a.behavior.fail
  for (let tick = 0; tick < 3; tick++) {
    await a.make().observe()
    await a.make().request()
  }
  expect(a.steered).toHaveLength(1)
  expect(state().delivery).toBe("unknown")
  a.transcript.set(state().command.messageID, {})
  await a.make().observe()
  expect(state()).toMatchObject({ delivery: "admitted", seenAt: null })
  // The Architect had the facts all along.
  expect((await reconcile(f))?.items).toHaveLength(1)
})

test("a request prepared before a crash is sent once later", async () => {
  const f = fixture()
  const task = workerTask(f)
  const a = accounts(f)
  fail(f, task, 6)
  evaluate(f)
  const concern = f.store.read((db) => openConcerns(db, f.root))[0]!
  a.handoff.prepareCheckpoint(
    {
      requestID: `detector-account:${concern.concernID}`,
      attemptID: task.attemptID,
      concernID: concern.concernID,
      evidenceBoundary: concern.boundary,
      intent: "status",
    },
    DETECTOR_ACTOR,
  )
  await a.service.request()
  await a.make().request()
  expect(a.steered).toHaveLength(1)
})

test("seen is recorded from the transcript without a reply; a later reply keeps the first observation", async () => {
  const f = fixture()
  const task = workerTask(f)
  const a = accounts(f)
  fail(f, task, 6)
  evaluate(f)
  await a.service.request()
  const state = () => f.store.read((db) => readCheckpoints(db, f.root, task.taskID))[0]!
  const { requestID, messageID } = state().command
  await a.service.observe()
  expect(state().seenAt).toBeNull()
  a.transcript.set(messageID, { seen: { messageID: "msg-next", at: 5_000 } })
  await a.service.observe()
  expect(state()).toMatchObject({ seenAt: 5_000, response: null })
  expect(respond(a.handoff, requestID, task).status).toBe("recorded")
  expect(state().seenAt).toBe(5_000)
  const history = a.handoff.readControlHistory({ attemptID: task.attemptID, limit: 2 }, ARCHITECT)!
  expect(history.events.map((event) => event.kind)).toEqual([
    "checkpoint-responded",
    "checkpoint-consumed",
  ])
  const older = a.handoff.readControlHistory(
    { attemptID: task.attemptID, limit: 50, cursor: history.nextCursor! },
    ARCHITECT,
  )!
  expect(older.events.map((event) => event.kind)).toEqual([
    "checkpoint-admitted",
    "checkpoint-admission-unknown",
    "checkpoint-prepared",
    "concern-recorded",
  ])
  expect(older.nextCursor).toBeNull()
  expect(() =>
    a.handoff.readControlHistory(
      { attemptID: task.attemptID },
      { ...ARCHITECT, sessionID: "architect-2" },
    ),
  ).toThrow("not the current owner")
})

test("a worker's answer notifies the Architect once, through a reload and after a decision", async () => {
  const f = fixture()
  const task = workerTask(f)
  const a = accounts(f)
  fail(f, task, 6)
  evaluate(f)
  const { delivery, fence } = f.reconciler("scheduler")
  expect((await reconcile(f))?.items).toHaveLength(1)
  await delivery.deliver(fence)
  await a.service.request()
  const { requestID } = f.store.read((db) => readCheckpoints(db, f.root, task.taskID))[0]!.command
  expect(await reconcile(f)).toBeUndefined()
  // The Architect decides first; the answer arrives afterwards and is still delivered.
  const concern = (await collect(f))[0]!.concern!
  a.handoff.recordRecoveryDisposition(
    {
      requestID: "decided",
      dispositionID: crypto.randomUUID(),
      concernID: concern.concernID,
      decision: "acknowledge",
      reason: "Ordinary test-first work",
      evidenceBoundary: concern.boundary,
    },
    ARCHITECT,
  )
  expect(await collect(f)).toEqual([])
  respond(a.handoff, requestID, task)
  const told = (await reconcile(f))!
  const text = recoveryBundleText(JSON.stringify(told))
  expect(text).toContain("Worker's account")
  expect(text).toContain("Regenerate the fixture")
  // Pending through a reload: still one row. Delivered: not raised again, not even at +6h.
  expect(await reconcile(f)).toBeUndefined()
  await delivery.deliver(fence)
  f.clock.at += RECOVERY_REPRAISE_MS + HOUR
  expect((await reconcile(f))?.items ?? []).toEqual([])
  // Decided work is not shown as struggling because its worker answered.
  expect(f.store.read((db) => openConcerns(db, f.root))).toEqual([])
})

test("a new answer is told in full beside the rest of the backlog, which is only named", async () => {
  const f = fixture()
  const [a1, a2] = [workerTask(f), workerTask(f)]
  const a = accounts(f)
  fail(f, a1, 6)
  fail(f, a2, 6)
  evaluate(f)
  await reconcile(f)
  const { delivery, fence } = f.reconciler("scheduler")
  await delivery.deliver(fence)
  await a.service.request()
  const { requestID } = f.store.read((db) => readCheckpoints(db, f.root, a1.taskID))[0]!.command
  respond(a.handoff, requestID, a1)
  const bundle = (await reconcile(f))!
  expect(bundle.items).toHaveLength(2)
  expect(bundle.told).toHaveLength(1)
  const text = recoveryBundleText(JSON.stringify(bundle))
  expect(text.split("Worker's account").length).toBe(2)
  expect(text).toContain("1 more, identified only")
  // Unread in the inbox, the replaced notice was never seen: everything is given in full.
  const second = f.store.read((db) => readCheckpoints(db, f.root, a2.taskID))[0]!.command
  await delivery.deliver(fence)
  const row = f.outbox().at(-1)!
  const message = f.store.outboxRowByID(row.id)!.message_id
  f.host.outcomeInbox = async () => [{ id: message }] as never
  respond(a.handoff, second.requestID, a2)
  expect((await reconcile(f))!.told).toBeUndefined()
})

test("a running worker's item never reads as idle work", async () => {
  const f = fixture()
  const task = workerTask(f)
  fail(f, task, 6, undefined, "(fail) parses a range\nexpected 3")
  evaluate(f)
  const running = recoveryBundleText(JSON.stringify(await reconcile(f)))
  expect(running).not.toMatch(/idle \d|nothing live|have waited/)
  expect(running).toContain("their workers were not stopped")
  expect(running).toContain(CHECK)
  expect(running).toContain("parses a range")
  // Stale work in the same notice keeps its own heading.
  f.plan({ state: "blocked", reason: "Dispatch failed" })
  const both = recoveryBundleText(JSON.stringify(await reconcile(f)))
  expect(both).toContain("1 task(s) not finished need an assessment")
  expect(both).toContain("1 item(s) across 1 plan(s) have waited at least 2h")
})

// The health check -----------------------------------------------------------------------------

const started = (f: F, task: Task, ago: number) =>
  transition(f, task, "WORKER_STARTED", Date.now() - ago, { attemptID: task.attemptID })
const healthRows = (f: F) =>
  f.store.read((db) =>
    db
      .query<{ state: string; payload: string }, []>(
        "SELECT state,payload FROM runner_outbox WHERE json_extract(payload,'$.status')='worker-health-check'",
      )
      .all(),
  )

test("the first health check comes at 60 minutes of worker time, once, and is not a struggle", async () => {
  const f = fixture()
  const [early, due] = [workerTask(f), workerTask(f)]
  const a = accounts(f)
  started(f, early, 59 * MINUTE)
  started(f, due, 60 * MINUTE)
  expect(evaluate(f)).toEqual([
    { concernID: healthConcernID(due.taskID), ruleID: "health-check", version: 1 },
  ])
  const { fence, delivery } = f.reconciler("scheduler")
  for (let tick = 0; tick < 3; tick++) {
    evaluate(f)
    bundles(f).raiseHealthChecks(fence)
    await a.make().request()
  }
  expect(healthRows(f)).toHaveLength(1)
  expect(a.steered.map((sent) => sent.attemptID)).toEqual([due.attemptID])
  await delivery.deliver(fence)
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]!.text).toContain("First health check at 1h of worker time")
  expect(f.sent[0]!.text).toContain("not an alarm")
  expect(f.sent[0]!.text).not.toMatch(/idle|struggl/)
  // Nowhere a struggling task is shown, and it keeps no finished plan from retirement.
  expect(f.store.read((db) => openConcerns(db, f.root))).toEqual([])
  expect(await collect(f)).toEqual([])
  expect(f.store.latestTransition(due.planID, due.taskID, "WORKER_CONCERN_RAISED")).toBeUndefined()
  f.setState(due.planID, "integrated")
  const plans = f.store.read((db) => classifyPlans(db, Date.now() + 400 * 24 * HOUR, 1))
  expect(plans.retired.map((plan) => plan.id)).toContain(due.planID)
  f.setState(due.planID, "running")
  // Its account is read with the task; it is not another notice, and +6h is quiet too.
  const { requestID } = f.store.read((db) => readCheckpoints(db, f.root, due.taskID))[0]!.command
  respond(a.handoff, requestID, due)
  f.clock.at += RECOVERY_REPRAISE_MS + HOUR
  evaluate(f)
  bundles(f).raiseHealthChecks(fence)
  expect(await reconcile(f)).toBeUndefined()
  await delivery.deliver(fence)
  expect(f.sent).toHaveLength(1)
  expect(
    f.store.read((db) => readRecoveryBrief(db, f.root, due, Date.now())).account?.nextApproach,
  ).toBe("Regenerate the fixture")
})

test("a notice about the same plan neither supersedes the health check nor drops it unread", async () => {
  const f = fixture()
  const task = workerTask(f)
  started(f, task, 2 * HOUR)
  evaluate(f)
  const { fence, delivery } = f.reconciler("scheduler")
  bundles(f).raiseHealthChecks(fence)
  const outcomeRow = (id: string) =>
    f.store.atomic((db) =>
      db
        .query(
          "INSERT INTO runner_outbox(id,plan_id,session_id,message_id,payload,state,resume,metadata,receipt) VALUES(?,?,'architect-1',?,?,'pending',1,?,NULL)",
        )
        .run(
          id,
          task.planID,
          `msg_${id}`,
          JSON.stringify({ status: "blocked", planID: task.planID, version: 99, reason: "held" }),
          JSON.stringify({
            lazersKind: "runner-outcome",
            lazersProjectID: "project",
            lazersProjectDirectory: f.root,
            lazersPlanID: task.planID,
            lazersOutboxID: id,
            lazersMessageID: `msg_${id}`,
            lazersSessionID: "architect-1",
            lazersStatus: "blocked",
            lazersVersion: 99,
          }),
        ),
    )
  outcomeRow("first")
  await delivery.deliver(fence)
  expect(healthRows(f).map((row) => row.state)).toEqual(["delivered"])
  expect(f.sent.at(-1)!.text).toContain("LAZERS health check")
  expect(f.sent.at(-1)!.text).toContain("held")
  // Unread in the inbox: a newer outcome of the plan replaces the notice and restates the check.
  const carrier = f.store.read((db) =>
    db
      .query<{ message_id: string; metadata: string }, []>(
        "SELECT message_id,metadata FROM runner_outbox WHERE id='first'",
      )
      .get(),
  )!
  f.host.outcomeInbox = async () =>
    [
      {
        id: carrier.message_id,
        type: "synthetic",
        delivery: "queue",
        metadata: JSON.parse(carrier.metadata),
      },
    ] as never
  f.host.cancelOutcome = async () => {}
  outcomeRow("second")
  await delivery.deliver(fence)
  expect(f.sent).toHaveLength(2)
  expect(f.sent.at(-1)!.text).toContain("LAZERS health check")
})

test("a paused Architect contact loses no health check and sends one notice afterwards", async () => {
  const f = fixture()
  const task = workerTask(f)
  started(f, task, 2 * HOUR)
  f.store.setArchitectContact("paused", "operator")
  evaluate(f)
  const { fence, delivery } = f.reconciler("scheduler")
  bundles(f).raiseHealthChecks(fence)
  await delivery.deliver(fence)
  expect(f.sent).toEqual([])
  f.store.setArchitectContact("enabled", "")
  bundles(f).raiseHealthChecks(fence)
  await delivery.deliver(fence)
  await delivery.deliver(fence)
  expect(f.sent).toHaveLength(1)
})

test("worker time leaves out queue time and recorded approval waits, adds attempts, and names what it cannot tell", () => {
  const f = fixture()
  const task = workerTask(f)
  const at = Date.now() - 10 * HOUR
  const wait = (offset: number) =>
    transition(f, { ...task, taskID: null }, "BLOCKED", at + offset, {
      reason: `Worker at ${f.root} has 1 pending permission request(s) and 0 pending form(s)`,
    })
  const cleared = (offset: number) =>
    transition(f, { ...task, taskID: null }, "WORKER_OBSERVATION_SETTLED", at + offset, {
      observation: "worker-approvals",
    })
  transition(f, task, "WORKER_STARTED", at)
  wait(10 * MINUTE)
  cleared(30 * MINUTE)
  transition(f, task, "WORKER_STOPPED", at + 60 * MINUTE, { outcome: "interrupted" })
  transition(f, task, "ATTEMPT_RESUMED", at + 5 * HOUR)
  wait(5 * HOUR + MINUTE)
  transition(f, task, "WORKER_STOPPED", at + 5 * HOUR + 19 * MINUTE, { outcome: "succeeded" })
  f.store.atomic((db) =>
    db.query("UPDATE runner_attempts SET state='verifying' WHERE id=?").run(task.attemptID),
  )
  const { workerTime } = f.store.read((db) => readRecoveryBrief(db, f.root, task, Date.now()))
  // 40 minutes of the first hour and 19 of the second run: 59, and no health check yet.
  expect(workerTime).toMatchObject({ ms: 59 * MINUTE, excludedWaitMs: 20 * MINUTE })
  expect(workerTime.limits.join()).toContain("1 approval wait(s) have no recorded end")
  expect(evaluate(f)).toEqual([])
})

test("a healthy long task gets its one look and nothing else", async () => {
  const f = fixture()
  const task = workerTask(f)
  started(f, task, 9 * HOUR)
  for (let n = 0; n < 12; n++) {
    run(f, task, Date.now() - 8 * HOUR + n * 10 * MINUTE, n % 2)
    edit(f, task, Date.now() - 8 * HOUR + n * 10 * MINUTE + MINUTE)
  }
  expect(evaluate(f).map((c) => c.ruleID)).toEqual(["health-check"])
  expect(evaluate(f)).toEqual([])
  expect(await collect(f)).toEqual([])
})

test("an Architect's follow-up on a health check returns as an ordinary concern", async () => {
  const f = fixture()
  const task = workerTask(f)
  started(f, task, 2 * HOUR)
  evaluate(f)
  const concern = f.store.read((db) => openConcerns(db, f.root, { healthChecks: true }))[0]!
  new HandoffStore(f.repository).recordRecoveryDisposition(
    {
      requestID: "later",
      dispositionID: crypto.randomUUID(),
      concernID: concern.concernID,
      decision: "follow-up",
      reason: "look again",
      evidenceBoundary: concern.boundary,
      followUp: { kind: "at", dueAt: new Date(f.clock.at + HOUR).toISOString() },
    },
    ARCHITECT,
  )
  expect(evaluate(f)).toEqual([])
  f.clock.at += 2 * HOUR
  expect(evaluate(f)).toMatchObject([{ ruleID: "health-check", version: 2 }])
  expect((await collect(f)).map((item) => item.concern?.version)).toEqual([2])
})

// Corrections ----------------------------------------------------------------------------------

/** A task whose check fails six times before `SEEN`, with its concern recorded. */
function struggling(f: F, output = "") {
  const task = workerTask(f)
  fail(f, task, 6, Date.now() - 3 * HOUR, output)
  evaluate(f)
  return { task, seen: Date.now() - 2 * HOUR }
}

test("a seen correction whose check fails the same way after a change is assessed once, without a doubled measure", async () => {
  const f = fixture()
  const { task, seen } = struggling(f)
  const sent = correction(f, task, seen)
  expect(evaluate(f)).toEqual([])
  edit(f, task, seen + MINUTE)
  run(f, task, seen + 2 * MINUTE, 1)
  expect(outcome(f, task)).toBe("recurred")
  expect(evaluate(f)).toMatchObject([{ ruleID: "check-recurring", version: 2 }])
  expect(evaluate(f)).toEqual([])
  const [item] = await collect(f)
  expect(item!.recommendation.action).toBe("assess")
  expect(item!.recommendation.because).toContain("The correction did not hold")
  expect(item!.recommendation.because).toContain("name the cause")
  expect(item!.concern!.line).toContain(sent.requestID)
  // The worker was never stopped, and more failures of the same correction say nothing new.
  expect(f.store.attempts(task.planID)[0]!.state).toBe("running")
  edit(f, task, seen + 3 * MINUTE)
  run(f, task, seen + 4 * MINUTE, 1)
  expect(evaluate(f)).toEqual([])
  const brief = f.store.read((db) => readRecoveryBrief(db, f.root, task, Date.now()))
  expect(brief.corrections).toMatchObject([{ result: "recurred", answered: false }])
  expect(renderRecoveryBrief(brief).join("\n")).toContain(
    "its check failed the same way after a change",
  )
})

test("a passing correction does not hide the same failure returning after another change", () => {
  const f = fixture()
  const { task, seen } = struggling(f, "(fail) one")
  correction(f, task, seen)
  edit(f, task, seen + MINUTE)
  run(f, task, seen + 2 * MINUTE, 0)
  expect(outcome(f, task)).toBe("passed")
  edit(f, task, seen + 3 * MINUTE)
  run(f, task, seen + 4 * MINUTE, 1, { output: "(fail) one" })
  expect(outcome(f, task)).toBe("recurred")
  expect(evaluate(f)).toMatchObject([{ ruleID: "check-recurring", version: 2 }])
})

test("a run already in flight when the correction was seen does not count, nor does a rerun with no change", () => {
  const f = fixture()
  const { task, seen } = struggling(f)
  correction(f, task, seen)
  run(f, task, seen - 1000, 1, { end: seen + 5 * MINUTE })
  expect(outcome(f, task)).toBe("not-rerun")
  run(f, task, seen + MINUTE, 1)
  expect(outcome(f, task)).toBe("unattempted")
  expect(evaluate(f)).toEqual([])
  // A finished turn is an attempt too, for a worker that edits through the shell.
  transition(f, task, "WORKER_STOPPED", seen + 2 * MINUTE, { outcome: "succeeded" })
  run(f, task, seen + 3 * MINUTE, 1)
  expect(outcome(f, task)).toBe("recurred")
})

test("only a seen, explicit correction with a check counts", () => {
  const cases: [string, Parameters<typeof correction>[3], number | null][] = [
    ["status request", { intent: "status" }, 0],
    ["unclassified checkpoint", { intent: undefined }, 0],
    ["never seen", {}, null],
  ]
  for (const [name, options, seenOffset] of cases) {
    const f = fixture()
    const { task, seen } = struggling(f)
    correction(f, task, seenOffset === null ? null : seen, options)
    edit(f, task, seen + MINUTE)
    run(f, task, seen + 2 * MINUTE, 1)
    expect(evaluate(f), name).toEqual([])
  }
})

test("a correction that names no check uses its concern's own", () => {
  const f = fixture()
  const { task, seen } = struggling(f)
  correction(f, task, seen, { check: false })
  edit(f, task, seen + MINUTE)
  run(f, task, seen + 2 * MINUTE, 1)
  expect(evaluate(f)).toMatchObject([{ ruleID: "check-recurring", version: 2 }])
})

test("improvement, a different failure, an environment exit and a pass are facts, not a failed correction", () => {
  const before = "(fail) one\n(fail) two"
  const cases: [string, string, { exit: number; output?: string }][] = [
    ["improved", "improved", { exit: 1, output: "(fail) one" }],
    ["changed", "changed", { exit: 1, output: "(fail) three" }],
    ["passed", "passed", { exit: 0 }],
    ["missing command", "not-rerun", { exit: 127 }],
    ["same failure", "recurred", { exit: 1, output: before }],
  ]
  for (const [name, expected, after] of cases) {
    const f = fixture()
    const { task, seen } = struggling(f, before)
    correction(f, task, seen)
    edit(f, task, seen + MINUTE)
    run(f, task, seen + 2 * MINUTE, after.exit, after.output ? { output: after.output } : {})
    expect(outcome(f, task), name).toBe(expected as never)
    expect(evaluate(f).length, name).toBe(expected === "recurred" ? 1 : 0)
  }
})

test("the episode, the correction and its result follow the task to a new attempt", async () => {
  const f = fixture()
  const { task, seen } = struggling(f)
  correction(f, task, seen)
  const attemptID = crypto.randomUUID()
  f.store.atomic((db) => {
    db.query("UPDATE runner_attempts SET state='failed' WHERE id=?").run(task.attemptID)
    db.query(
      `INSERT INTO runner_attempts(id,plan_id,project_directory,task_id,number,session_id,message_id,workspace,base_commit,artifact,policy,state,started_at,token_count)
       SELECT ?,plan_id,project_directory,task_id,2,?,?,workspace,base_commit,NULL,policy,'running',?,0 FROM runner_attempts WHERE id=?`,
    ).run(attemptID, `worker-${attemptID}`, `m-${attemptID}`, seen + MINUTE, task.attemptID)
  })
  f.sessions.set(`worker-${attemptID}`, {
    ...architect(`worker-${attemptID}`),
    agent: "worker",
    busy: true,
  })
  transition(f, task, "WORKER_STOPPED", seen + MINUTE, { outcome: "succeeded" })
  const a = accounts(f)
  await a.service.request()
  expect(a.steered).toHaveLength(0)
  run(f, task, seen + 2 * MINUTE, 1, { attemptID })
  expect(evaluate(f)).toMatchObject([{ concernID: checkConcernID(task.taskID, KEY), version: 2 }])
  // Starting another run does not resolve the failure this worker reproduced.
  progress(
    f,
    task,
    seen + 3 * MINUTE,
    { tool: "shell", command: { text: CHECK, workdir: ".", status: "running" } },
    attemptID,
  )
  // The task's concern steers the attempt that runs now.
  await a.service.request()
  expect(a.steered.map((sent) => sent.attemptID)).toEqual([attemptID])
  const history = a.handoff.readControlHistory({ attemptID }, ARCHITECT)!
  expect(history.events.map((event) => event.kind)).toContain("checkpoint-consumed")
})

test("two failing checks are two concerns; fixing one leaves the other", () => {
  const f = fixture()
  const task = workerTask(f)
  const other = "bun test src/b.test.ts"
  fail(f, task, 6)
  for (let n = 0; n < 6; n++)
    run(f, task, Date.now() - 100 * MINUTE + n * MINUTE, 1, { command: other })
  expect(evaluate(f)).toHaveLength(2)
  run(f, task, Date.now() - MINUTE, 0)
  expect(
    f.store.read((db) => openConcerns(db, f.root)).map((concern) => concern.concernID),
  ).toEqual([checkConcernID(task.taskID, JSON.stringify([other, "."]))])
})
