import { allPlans } from "./store-plans.fixture.ts"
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
} from "./recovery-bundle.fixture.ts"
import { runbook } from "../guidance/index.ts"
import { coalescedOutcomeText, outcomeText } from "./outcome.ts"
import {
  RECOVERY_BUNDLE_EVENT,
  RECOVERY_REPRAISE_MS,
  RECOVERY_STALE_MS,
  recoveryBundleText,
  recommend,
  type RecoveryFacts,
  type RecoveryReuse,
} from "./recovery-bundle.ts"
import { meterReads } from "./read-meter.fixture.ts"
import { RecoveryDetector } from "../recovery/detector.ts"
import { HandoffStore } from "../recovery/handoff/store.ts"
import { PROJECT_RECONCILIATION_INTERVAL_MS } from "./scheduler-coordinator.ts"

useRecoveryFixtureCleanup()

test("stale held, failed, accepted, cleanup-blocked and cancelling work is collected; the rest is not", async () => {
  const f = fixture()
  const held = f.plan({ state: "blocked", reason: "Mechanical candidate did not apply" })
  const failed = f.plan({
    state: "running",
    node: "failed",
    nodeReason: "Task exited 1: verification failed",
  })
  const accepted = f.plan({ state: "accepted", artifact: f.base })
  const cleanup = f.plan({ state: "cleanup-blocked", reason: "worktree is not idle" })
  const cancelling = f.plan({ state: "cancelling", reason: "cancellation not progressing" })
  // Not collected.
  f.plan({ state: "cancelled" })
  f.plan({ state: "integrated" })
  const fresh = f.plan({ state: "blocked", reason: "Dispatch failed" })
  f.touch(fresh.planID)
  const waitingForHuman = f.plan({ state: "blocked", reason: "pending permission request" })
  const disposed = f.plan({ state: "running", node: "failed", nodeReason: "Task exited 1" })
  f.store.atomic((db) =>
    db
      .query(
        "INSERT INTO task_dispositions(project_directory,task_id,request_id,payload,disposition,reason,evidence,related_task_ids,session_id,agent,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        f.root,
        disposed.taskID,
        "dispose-1",
        "{}",
        "superseded",
        "Replaced by a fresh task",
        JSON.stringify([{ kind: "artifact", reference: "replaced" }]),
        "[]",
        "architect-1",
        "architect",
        new Date().toISOString(),
      ),
  )

  const items = await collect(f)
  const byPlan = new Map(items.map((item) => [item.planID + (item.taskID ?? ""), item]))
  const kinds = (planID: string) =>
    items.filter((item) => item.planID === planID).map((item) => item.kind)
  expect(kinds(held.planID)).toContain("held-plan")
  expect(kinds(failed.planID)).toEqual(["failed-task"])
  expect(kinds(accepted.planID)).toEqual(["accepted-unintegrated"])
  expect(kinds(cleanup.planID)).toEqual(["cleanup-blocked"])
  expect(kinds(cancelling.planID)).toEqual(["stuck-cancelling"])
  expect(kinds(fresh.planID)).toEqual([])
  expect(kinds(waitingForHuman.planID)).toEqual([])
  expect(items.some((item) => item.state === "cancelled" || item.state === "integrated")).toBe(
    false,
  )
  const task = byPlan.get(failed.planID + failed.taskID)!
  expect(task.reference).toMatch(/^LZ-\d+$/)
  expect(task.title).toBe("Task number 2.")
  expect(task.holdFamily).toBe("check-failed")
  expect(task.actions).toContain("retry")
  expect(task.actions).toContain("cancel")
  expect(task.ageMs).toBeGreaterThanOrEqual(RECOVERY_STALE_MS)
})

test("an undecided scope divergence is a recoverable hold that recommends the scope decision", async () => {
  const f = fixture()
  const reason =
    "Scope divergence needs a decision: 1 change(s) outside the task's scope: src/x.ts (existing file, modified +4 -1). Accept with amend-scope and a reason, send it back, or cancel."
  const { planID } = f.plan({ state: "blocked", reason })
  const items = await collect(f)
  const item = items.find((candidate) => candidate.planID === planID)!
  expect(item.holdFamily).toBe("scope-divergence")
  expect(item.actions).toContain("amend-scope")
  expect(item.actions).toContain("cancel")
  expect(item.recommendation.action).toBe("amend-scope")
})

test("a failed task wakes Architect while its plan is still making progress", async () => {
  const f = fixture()
  const { planID, taskID } = f.plan({
    state: "running",
    node: "failed",
    nodeReason: "Verification behavior exited with code 1",
  })
  f.touch(planID, 0, "WORKER_STARTED")
  const scheduler = f.reconciler("scheduler")
  const bundle = await scheduler.bundles.reconcile(scheduler.fence)
  expect(bundle?.items).toMatchObject([{ kind: "failed-task", planID, taskID }])
  await scheduler.delivery.deliver(scheduler.fence)
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]).toMatchObject({ sessionID: "architect-1" })
  expect(f.sent[0]!.text).toContain("1 failed task(s) need recovery or replanning")
  expect(f.sent[0]!.text).toContain("Verification behavior exited with code 1")
  f.touch(planID)
  expect(await scheduler.bundles.reconcile(scheduler.fence)).toBeUndefined()
})

test("a hold that is only re-observed stays stale; an Architect action makes it fresh", async () => {
  const f = fixture()
  const { planID } = f.plan({ state: "blocked", reason: "Dispatch failed" })
  f.touch(planID, 0, "OUTCOME_OWNER_TRANSFER_UNCERTAIN")
  f.touch(planID, 0, "CLEANUP_BLOCKED")
  expect((await collect(f)).length).toBe(1)
  f.touch(planID, HOUR, "RECONCILE_REQUESTED")
  expect(await collect(f)).toEqual([])
})

test("a live worker or a pending question keeps the work out", async () => {
  const f = fixture()
  const { planID, taskID } = f.plan({ state: "blocked", reason: "Dispatch failed" })
  f.store.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_attempts(id,plan_id,project_directory,task_id,number,session_id,message_id,workspace,base_commit,artifact,policy,state,started_at)
         VALUES('a1',?,?,?,1,'worker-1','m1',?,?,NULL,'{}','running',?)`,
      )
      .run(planID, f.root, taskID, f.root, f.base, Date.now()),
  )
  f.sessions.set("worker-1", { ...architect("worker-1"), agent: "worker", busy: true })
  expect(await collect(f)).toEqual([])
  f.sessions.set("worker-1", { ...architect("worker-1"), agent: "worker", pendingInput: true })
  expect(await collect(f)).toEqual([])
  f.sessions.set("worker-1", { ...architect("worker-1"), agent: "worker" })
  expect((await collect(f)).length).toBe(1)
})

const reuse = (patch: Partial<RecoveryReuse> = {}): RecoveryReuse => ({
  artifact: null,
  artifactInLanding: null,
  checksPassed: null,
  worktree: null,
  worker: "none",
  ...patch,
})
const facts = (
  patch: Partial<Omit<RecoveryFacts, "reuse">> & { reuse?: Partial<RecoveryReuse> },
): RecoveryFacts => ({
  kind: "failed-task",
  family: undefined,
  hasTask: true,
  actions: ["resume", "retry", "retained-repair", "verify-retained", "integrated", "cancel"],
  ...patch,
  reuse: reuse(patch.reuse),
})

test("the recommendation follows the recorded facts", () => {
  const sha = "1234567890abcdef"
  expect(
    recommend(
      facts({
        kind: "accepted-unintegrated",
        hasTask: false,
        reuse: { artifact: sha, artifactInLanding: true },
      }),
    ).action,
  ).toBe("integrated")
  expect(recommend(facts({ reuse: { artifact: sha, artifactInLanding: true } })).action).toBe(
    "cancel",
  )
  expect(
    recommend(
      facts({
        reuse: {
          artifact: sha,
          checksPassed: true,
          worktree: { path: "/w", unmergedCommits: 2, uncommitted: false },
        },
      }),
    ).action,
  ).toBe("verify-retained")
  expect(
    recommend(facts({ reuse: { worktree: { path: "/w", unmergedCommits: 0, uncommitted: true } } }))
      .action,
  ).toBe("retained-repair")
  expect(recommend(facts({ reuse: { worker: "present" } })).action).toBe("resume")
  expect(recommend(facts({ reuse: { worker: "missing" } })).action).toBe("retry")
  expect(
    recommend(facts({ family: "scope-violation", actions: ["amend-scope", "cancel"] })).action,
  ).toBe("amend-scope")
  expect(
    recommend(facts({ family: "scope-divergence", actions: ["amend-scope", "cancel"] })).action,
  ).toBe("amend-scope")
  expect(
    recommend(facts({ family: "uncertain-effect", actions: ["reconcile", "cancel"] })).action,
  ).toBe("reconcile")
  expect(
    recommend(
      facts({
        kind: "accepted-unintegrated",
        hasTask: false,
        reuse: { artifact: sha, artifactInLanding: false },
      }),
    ).action,
  ).toBeNull()
  // An action the state does not offer falls back to one it does.
  expect(recommend(facts({ reuse: { worker: "missing" }, actions: ["cancel"] })).action).toBe(
    "cancel",
  )
})

test("reuse facts are read from git: an artifact already in the landing branch is recommended as done", async () => {
  const f = fixture()
  const accepted = f.plan({ state: "accepted", artifact: f.base })
  const item = (await collect(f)).find((entry) => entry.planID === accepted.planID)!
  expect(item.reuse.artifact).toBe(f.base)
  expect(item.reuse.artifactInLanding).toBe(true)
  expect(item.recommendation.action).toBe("integrated")
  expect(item.actions).toContain("integrated")
})

test("nothing is sent while contact is paused; one bundle is sent on unpause", async () => {
  const f = fixture()
  f.plan({ state: "blocked", reason: "Dispatch failed" })
  f.plan({ state: "running", node: "failed", nodeReason: "Task exited 1" })
  f.store.setArchitectContact("paused", "operator")
  const a = f.reconciler("scheduler")
  expect(await a.bundles.reconcile(a.fence)).toBeUndefined()
  expect(await a.delivery.deliver(a.fence)).toBe(false)
  expect(f.outbox()).toEqual([])
  expect(f.sent).toEqual([])
  // The pending set is retained while paused.
  expect((await a.bundles.collect()).length).toBeGreaterThan(1)

  f.store.setArchitectContact("enabled", "")
  const bundle = await a.bundles.reconcile(a.fence)
  expect(bundle?.count).toBeGreaterThan(1)
  await a.delivery.deliver(a.fence)
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]!.sessionID).toBe("architect-1")
  expect(f.sent[0]!.text).toContain("LAZERS recovery bundle")
  expect(f.sent[0]!.text).toMatch(/LZ-\d+/)
  expect(f.outbox().map((row) => row.state)).toEqual(["delivered"])
  expect(allPlans(f.store).length).toBeGreaterThan(1)
  const status = await a.bundles.status()
  expect(status.items).toBe(bundle!.count)
  expect(status.open).toMatchObject({ state: "delivered", count: bundle!.count })
})

test("a restart or a second reconciler does not send a second bundle", async () => {
  const f = fixture()
  f.plan({ state: "blocked", reason: "Dispatch failed" })
  const a = f.reconciler("scheduler")
  const b = { ...f.reconciler("scheduler"), fence: a.fence }
  const raised = await Promise.all([a.bundles.reconcile(a.fence), b.bundles.reconcile(b.fence)])
  expect(raised.filter(Boolean)).toHaveLength(1)
  await a.delivery.deliver(a.fence)
  expect(f.sent).toHaveLength(1)
  // Restart: a new scheduler owner after the lease lapses.
  f.clock.at += 60_000
  const restarted = f.reconciler("scheduler-after-restart")
  expect(await restarted.bundles.reconcile(restarted.fence)).toBeUndefined()
  await restarted.delivery.deliver(restarted.fence)
  expect(f.sent).toHaveLength(1)
  expect(f.outbox()).toHaveLength(1)
  expect(
    f.store.atomic(
      (db) =>
        db
          .query<{ n: number }, [string]>(
            "SELECT count(*) AS n FROM runner_transitions WHERE event=?",
          )
          .get(RECOVERY_BUNDLE_EVENT)!.n,
    ),
  ).toBe(1)
})

test("resolving an item drops it; a new stale item raises one replacing bundle", async () => {
  const f = fixture()
  const first = f.plan({ state: "blocked", reason: "Dispatch failed" })
  const second = f.plan({ state: "blocked", reason: "Dispatch failed" })
  const a = f.reconciler("scheduler")
  await a.bundles.reconcile(a.fence)
  await a.delivery.deliver(a.fence)
  expect(f.sent).toHaveLength(1)

  // Resolve one: the remaining item is still covered, so nothing new is sent.
  f.setState(first.planID, "cancelled")
  f.touch(first.planID)
  expect((await a.bundles.collect()).map((item) => item.planID)).toEqual([second.planID])
  expect(await a.bundles.reconcile(a.fence)).toBeUndefined()

  // A new stale item: one new bundle that lists everything and replaces the old.
  const third = f.plan({ state: "blocked", reason: "Dispatch failed" })
  const replaced = await a.bundles.reconcile(a.fence)
  expect(replaced?.planIDs.toSorted()).toEqual([second.planID, third.planID].toSorted())
  expect(replaced?.replaces).toBe(f.outbox()[0]!.id)
  await a.delivery.deliver(a.fence)
  expect(f.sent).toHaveLength(2)
  expect(f.sent[1]!.text).toContain("replaces the earlier one")

  // Unchanged items are not raised again until the re-raise interval passes.
  expect(await a.bundles.reconcile(a.fence)).toBeUndefined()
  f.clock.at += RECOVERY_REPRAISE_MS + 1
  const again = await a.bundles.reconcile(a.fence)
  expect(again?.count).toBe(2)
  expect(again?.generation).toBe(3)
})

test("a pending bundle is superseded by its replacement instead of piling up", async () => {
  const f = fixture()
  f.plan({ state: "blocked", reason: "Dispatch failed" })
  const a = f.reconciler("scheduler")
  await a.bundles.reconcile(a.fence)
  f.plan({ state: "blocked", reason: "Dispatch failed" })
  await a.bundles.reconcile(a.fence)
  expect(f.outbox().map((row) => row.state)).toEqual(["superseded", "pending"])
  await a.delivery.deliver(a.fence)
  expect(f.sent).toHaveLength(1)
})

test("an archived owner gets a bound continuation while another live Architect keeps its own work", async () => {
  const f = fixture()
  f.sessions.set("old-owner", architect("old-owner", true))
  const { planID } = f.plan({ state: "blocked", reason: "Dispatch failed", owner: "old-owner" })
  const a = f.reconciler("scheduler")
  await a.bundles.reconcile(a.fence)
  await a.delivery.deliver(a.fence)
  expect(f.sent.map((message) => message.sessionID)).toEqual(["created-1"])
  expect(f.store.plan(planID)!.owner).toBe("created-1")
  expect(f.store.latestTransition(planID, null, "OWNER_ADOPTED")).toBeDefined()
})

test("each Architect receives only its own stale decisions after restart", async () => {
  const f = fixture()
  f.sessions.set("second", architect("second"))
  const first = f.plan({ state: "blocked", reason: "Dispatch failed" })
  const second = f.plan({ state: "blocked", reason: "Dispatch failed", owner: "second" })
  const a = f.reconciler("scheduler")
  await a.bundles.reconcile(a.fence)
  await a.delivery.deliver(a.fence)
  expect(f.sent.map((row) => row.sessionID).sort()).toEqual(["architect-1", "second"])
  for (const notice of f.sent) {
    const mine = notice.sessionID === "second" ? second : first
    const other = mine === first ? second : first
    expect(notice.text).toContain(mine.planID)
    expect(notice.text).not.toContain(other.planID)
  }
  const restarted = f.reconciler("scheduler")
  await restarted.bundles.reconcile(restarted.fence)
  await restarted.delivery.deliver(restarted.fence)
  expect(f.sent).toHaveLength(2)
})

test("with no live Architect the existing continuation path creates one", async () => {
  const f = fixture()
  f.sessions.set("architect-1", architect("architect-1", true))
  f.plan({ state: "blocked", reason: "Dispatch failed" })
  const a = f.reconciler("scheduler")
  await a.bundles.reconcile(a.fence)
  await a.delivery.deliver(a.fence)
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]!.sessionID).toBe("created-1")
})

test("a bundle replaced by an unreachable Architect is retried later, not every tick", async () => {
  const f = fixture()
  f.plan({ state: "blocked", reason: "Dispatch failed" })
  const a = f.reconciler("scheduler")
  await a.bundles.reconcile(a.fence)
  f.sessions.get("architect-1")!.archived = true
  await a.delivery.deliver(a.fence)
  expect(f.outbox().map((row) => row.state)).toEqual(["superseded"])
  expect(await a.bundles.reconcile(a.fence)).toBeUndefined()
  f.clock.at += 10 * 60_000
  f.sessions.get("architect-1")!.archived = false
  expect(await a.bundles.reconcile(a.fence)).toBeDefined()
})

test("the bundle text states what to do and lists each item with its advice", async () => {
  const f = fixture()
  f.plan({ state: "blocked", reason: "Dispatch failed" })
  const a = f.reconciler("scheduler")
  const bundle = (await a.bundles.reconcile(a.fence))!
  const text = outcomeText(JSON.stringify(bundle))
  expect(text).toContain("work through all of it in one pass")
  expect(text).toContain("Recommended:")
  expect(text).toContain(runbook("recovery-bundle"))
  expect(text).not.toContain(runbook("worker-concerns"))
  expect(coalescedOutcomeText([{ planID: bundle.planID, payload: JSON.stringify(bundle) }])).toBe(
    text,
  )
})

test("the detector records one concern per rule, the bundle carries it once, and replay adds nothing", async () => {
  const f = fixture()
  const calm = runningTask(f, 1)
  const grind = runningTask(f, 3)
  const { fence } = f.reconciler("scheduler")
  const first = detector(f).evaluate("scheduler", fence)
  expect(first.map((c) => c.ruleID)).toEqual(["verify-rounds-repeated"])
  expect(detector(f).evaluate("scheduler", fence)).toEqual([])
  expect(
    f.store.latestTransition(grind.planID, grind.taskID, "WORKER_CONCERN_RAISED"),
  ).toMatchObject({ ruleID: "verify-rounds-repeated", version: 1 })
  expect(
    f.store.latestTransition(calm.planID, calm.taskID, "WORKER_CONCERN_RAISED"),
  ).toBeUndefined()

  const items = await collect(f)
  expect(items.map((item) => [item.kind, item.taskID])).toEqual([["worker-concern", grind.taskID]])
  expect(items[0]!.concern).toMatchObject({ ruleID: "verify-rounds-repeated", version: 1 })
  const bundle = await f.reconciler("scheduler").bundles.reconcile(fence)
  expect(bundle?.items).toHaveLength(1)
  const text = recoveryBundleText(JSON.stringify(bundle))
  expect(text).toContain("Concern verify-rounds-repeated")
  // A worker-concern item opens the concern and controls runbooks; stale work opens its own.
  expect(text).not.toContain(runbook("recovery-bundle"))
  expect(text).toContain(runbook("worker-concerns"))
  expect(text).toContain(runbook("recovery-controls"))
  expect(await f.reconciler("scheduler").bundles.reconcile(fence)).toBeUndefined()
})

test.each(["phase", "owner", "completion tool"] as const)(
  "a concern bundle is not sent after its %s binding changes",
  async (change) => {
    const f = fixture()
    const grind = runningTask(f, 3)
    const scheduler = f.reconciler("scheduler")
    detector(f).evaluate("scheduler", scheduler.fence)
    const bundle = await scheduler.bundles.reconcile(scheduler.fence)
    expect(bundle?.items[0]).toMatchObject({ kind: "worker-concern", attemptID: grind.attemptID })

    if (change === "phase") {
      f.store.atomic((db) =>
        db.query("UPDATE runner_attempts SET state='verifying' WHERE id=?").run(grind.attemptID),
      )
    } else if (change === "completion tool") {
      f.store.atomic((db) =>
        db
          .query(
            "UPDATE runner_attempts SET policy=json_set(policy,'$.completionTool','lz-complete-implementation') WHERE id=?",
          )
          .run(grind.attemptID),
      )
    } else {
      f.sessions.set("architect-2", {
        ...f.sessions.get(ARCHITECT.sessionID)!,
        id: "architect-2",
      })
      expect(f.store.adoptPlanOwner(grind.planID, ARCHITECT.sessionID, "architect-2")).toBe(true)
    }
    await scheduler.delivery.deliver(scheduler.fence)
    expect(f.sent).toHaveLength(0)
    expect(f.outbox().map((row) => row.state)).toEqual(["superseded"])
  },
)

test("an acknowledgement suppresses reviewed evidence; only materially new evidence or a due follow-up returns", async () => {
  const f = fixture()
  const grind = runningTask(f, 3)
  const { fence } = f.reconciler("scheduler")
  detector(f).evaluate("scheduler", fence)
  const handoff = new HandoffStore(f.repository)
  const concern = (await collect(f))[0]!.concern!
  const decide = (requestID: string, input: object) =>
    handoff.recordRecoveryDisposition(
      {
        requestID,
        dispositionID: crypto.randomUUID(),
        concernID: concern.concernID,
        reason: "reviewed",
        evidenceBoundary: concern.boundary,
        ...input,
      },
      { sessionID: "architect-1", agent: "architect", role: "architect" },
    )
  expect(decide("ack-1", { decision: "acknowledge" }).status).toBe("recorded")
  expect(await collect(f)).toEqual([])
  // 30M more tokens is not double the 60M the Architect reviewed ... 60M more is.
  const addTokens = (count: number) =>
    f.store.atomic((db) => {
      db.query("UPDATE runner_attempts SET token_count=token_count+? WHERE id=?").run(
        count,
        grind.attemptID,
      )
    })
  addTokens(30_000_000)
  expect(detector(f).evaluate("scheduler", fence)).toEqual([])
  addTokens(30_000_000)
  expect(detector(f).evaluate("scheduler", fence)).toHaveLength(1)
  expect((await collect(f))[0]!.concern!.version).toBe(2)
  // A deferred follow-up is honoured: nothing before it is due, a new version when it is.
  const due = new Date(f.clock.at + HOUR).toISOString()
  const latest = (await collect(f))[0]!.concern!
  handoff.recordRecoveryDisposition(
    {
      requestID: "follow-1",
      dispositionID: crypto.randomUUID(),
      concernID: latest.concernID,
      decision: "follow-up",
      reason: "look again",
      evidenceBoundary: latest.boundary,
      followUp: { kind: "at", dueAt: due },
    },
    { sessionID: "architect-1", agent: "architect", role: "architect" },
  )
  expect(await collect(f)).toEqual([])
  expect(detector(f).evaluate("scheduler", fence)).toEqual([])
  f.clock.at += 2 * HOUR
  expect(detector(f).evaluate("scheduler", fence)).toHaveLength(1)
  expect((await collect(f))[0]!.concern!.version).toBe(3)
})

/** The Architect's follow-up on a concern's latest version, decided on the fixture clock. */
function followUp(
  f: ReturnType<typeof fixture>,
  concern: { concernID: string; boundary: { fromSequence: number; throughSequence: number } },
  promise: { kind: "condition"; condition: string } | { kind: "at"; dueAt: string },
) {
  const receipt = new HandoffStore(f.repository, () =>
    new Date(f.clock.at).toISOString(),
  ).recordRecoveryDisposition(
    {
      requestID: crypto.randomUUID(),
      dispositionID: crypto.randomUUID(),
      concernID: concern.concernID,
      decision: "follow-up",
      reason: "Look again",
      evidenceBoundary: concern.boundary,
      followUp: promise,
    },
    ARCHITECT,
  )
  expect(receipt.status).toBe("recorded")
}

const condition = { kind: "condition", condition: "Review the next check result" } as const

/** Something the task recorded, at the fixture clock. */
const recordedCheck = (f: ReturnType<typeof fixture>, task: { planID: string; taskID: string }) =>
  f.store.atomic((db) =>
    db
      .query(
        "INSERT INTO runner_transitions(plan_id,task_id,version,event,payload,created_at) VALUES(?,?,1,'VERIFY','{}',?)",
      )
      .run(task.planID, task.taskID, f.clock.at),
  )

const recordedProgress = (
  f: ReturnType<typeof fixture>,
  task: { planID: string; taskID: string; attemptID: string },
) =>
  f.store.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_progress(project_directory,project_id,plan_id,task_id,attempt_id,session_id,at,source,sources_json,kind,event_ids_json,call_id,dedupe_key,payload)
         VALUES(?,?,?,?,?,?,?,'t','[]','tool','[]',?,?,'{}')`,
      )
      .run(
        f.root,
        "project",
        task.planID,
        task.taskID,
        task.attemptID,
        `worker-${task.attemptID}`,
        f.clock.at,
        crypto.randomUUID(),
        crypto.randomUUID(),
      ),
  )

const setTokens = (f: ReturnType<typeof fixture>, attemptID: string, tokens: number) =>
  f.store.atomic((db) =>
    db.query("UPDATE runner_attempts SET token_count=? WHERE id=?").run(tokens, attemptID),
  )

function nextAttempt(
  f: ReturnType<typeof fixture>,
  task: { planID: string; taskID: string; attemptID: string },
) {
  const attemptID = crypto.randomUUID()
  f.store.atomic((db) => {
    db.query("UPDATE runner_attempts SET state='failed',token_count=0 WHERE id=?").run(
      task.attemptID,
    )
    db.query(
      `INSERT INTO runner_attempts(id,plan_id,project_directory,task_id,number,session_id,message_id,workspace,base_commit,artifact,policy,state,started_at,token_count)
       VALUES(?,?,?,?,2,?,?,?,?,NULL,'{}','running',?,0)`,
    ).run(
      attemptID,
      task.planID,
      f.root,
      task.taskID,
      `worker-${attemptID}`,
      `m-${attemptID}`,
      f.root,
      f.base,
      f.clock.at,
    )
  })
  return attemptID
}

function manualConcern(f: ReturnType<typeof fixture>, attemptID: string, ruleID: string) {
  const concernID = crypto.randomUUID()
  const boundary = { fromSequence: 0, throughSequence: 0 }
  const receipt = new HandoffStore(f.repository).recordConcern(
    {
      requestID: crypto.randomUUID(),
      concernID,
      sourceAttemptID: attemptID,
      ruleID,
      reason: "The worker may be solving the wrong problem",
      evidenceBoundary: boundary,
      evidence: [{ kind: "trajectory", reference: "the worker's last summary" }],
    },
    ARCHITECT,
  )
  expect(receipt.status).toBe("recorded")
  return { concernID, boundary }
}

test.each([
  [false, recordedProgress],
  [true, recordedCheck],
])(
  "a condition follow-up returns on the scheduler cadence once the task changed (rule clears: %s)",
  async (clearRule, change) => {
    const f = fixture()
    const grind = runningTask(f, 3)
    const { fence } = f.reconciler("scheduler")
    detector(f).evaluate("scheduler", fence)
    const concern = (await collect(f))[0]!.concern!
    const scheduler = f.reconciler("scheduler")
    await scheduler.bundles.reconcile(fence)
    await scheduler.delivery.deliver(fence)
    expect(f.sent).toHaveLength(1)
    followUp(f, concern, condition)
    if (clearRule) setTokens(f, grind.attemptID, 0)
    f.clock.at += PROJECT_RECONCILIATION_INTERVAL_MS - 1
    change(f, grind)
    expect(detector(f).evaluate("scheduler", fence)).toEqual([])
    f.clock.at += 1
    expect(detector(f).evaluate("scheduler", fence)).toHaveLength(1)
    expect((await collect(f))[0]!.concern!.version).toBe(2)
    await scheduler.bundles.reconcile(fence)
    await scheduler.delivery.deliver(fence)
    expect(f.sent).toHaveLength(2)
    expect(f.sent[1]!.sessionID).toBe("architect-1")
    expect(detector(f).evaluate("scheduler", fence)).toEqual([])
  },
)

test.each([false, true])(
  "an unchanged task costs no Architect turn on its condition (rule clears: %s)",
  async (clearRule) => {
    const f = fixture()
    const grind = runningTask(f, 3)
    const { fence } = f.reconciler("scheduler")
    detector(f).evaluate("scheduler", fence)
    followUp(f, (await collect(f))[0]!.concern!, condition)
    if (clearRule) setTokens(f, grind.attemptID, 0)
    for (let pass = 0; pass < 12; pass++) {
      f.clock.at += PROJECT_RECONCILIATION_INTERVAL_MS
      expect(detector(f).evaluate("scheduler", fence)).toEqual([])
    }
    expect(await collect(f)).toEqual([])
    // The first recorded result brings it back, once.
    recordedCheck(f, grind)
    expect(detector(f).evaluate("scheduler", fence)).toHaveLength(1)
    expect(detector(f).evaluate("scheduler", fence)).toEqual([])
  },
)

test("the newest decision on a concern version is the one that holds", async () => {
  const f = fixture()
  const grind = runningTask(f, 3)
  const { fence } = f.reconciler("scheduler")
  detector(f).evaluate("scheduler", fence)
  const concern = (await collect(f))[0]!.concern!
  const acknowledge = () =>
    new HandoffStore(f.repository, () =>
      new Date(f.clock.at).toISOString(),
    ).recordRecoveryDisposition(
      {
        requestID: crypto.randomUUID(),
        dispositionID: crypto.randomUUID(),
        concernID: concern.concernID,
        decision: "acknowledge",
        reason: "Settled",
        evidenceBoundary: concern.boundary,
      },
      ARCHITECT,
    )
  const advance = () => {
    f.clock.at += PROJECT_RECONCILIATION_INTERVAL_MS
    recordedCheck(f, grind)
  }
  // Acknowledged after the follow-up, with the rule matching and then cleared: no follow-up is due.
  followUp(f, concern, condition)
  expect(acknowledge().status).toBe("recorded")
  advance()
  expect(detector(f).evaluate("scheduler", fence)).toEqual([])
  setTokens(f, grind.attemptID, 0)
  expect(detector(f).evaluate("scheduler", fence)).toEqual([])
  // Promised again after the acknowledgement: it returns, once.
  followUp(f, concern, condition)
  advance()
  expect(detector(f).evaluate("scheduler", fence)).toEqual([
    { concernID: concern.concernID, ruleID: concern.ruleID, version: 2 },
  ])
  expect(detector(f).evaluate("scheduler", fence)).toEqual([])
})

test("a promised time returns whether or not the task changed", async () => {
  const f = fixture()
  const grind = runningTask(f, 3)
  const { fence } = f.reconciler("scheduler")
  detector(f).evaluate("scheduler", fence)
  followUp(f, (await collect(f))[0]!.concern!, {
    kind: "at",
    dueAt: new Date(f.clock.at + HOUR).toISOString(),
  })
  setTokens(f, grind.attemptID, 0)
  f.clock.at += HOUR - 1
  expect(detector(f).evaluate("scheduler", fence)).toEqual([])
  f.clock.at += 1
  expect(detector(f).evaluate("scheduler", fence)).toHaveLength(1)
})

test("a follow-up on a task-wide concern keeps its identity when a new attempt is latest", async () => {
  const f = fixture()
  const grind = runningTask(f, 3)
  const { fence } = f.reconciler("scheduler")
  detector(f).evaluate("scheduler", fence)
  const concern = (await collect(f))[0]!.concern!
  followUp(f, concern, condition)
  f.clock.at += PROJECT_RECONCILIATION_INTERVAL_MS
  nextAttempt(f, grind)
  expect(detector(f).evaluate("scheduler", fence)).toEqual([
    { concernID: concern.concernID, ruleID: concern.ruleID, version: 2 },
  ])
  // The old concern cannot wake a replacement operation; the durable phase binds the wake to the
  // exact implementation attempt that produced it.
  expect(await collect(f)).toEqual([])
  expect(detector(f).evaluate("scheduler", fence)).toEqual([])
})

test.each([false, true])(
  "a follow-up on an Architect's own concern returns on that concern (new attempt: %s)",
  async (replaced) => {
    const f = fixture()
    const task = runningTask(f, 1)
    const { fence } = f.reconciler("scheduler")
    const concern = manualConcern(f, task.attemptID, "wrong-direction")
    followUp(f, concern, condition)
    f.clock.at += PROJECT_RECONCILIATION_INTERVAL_MS
    if (replaced) nextAttempt(f, task)
    else recordedProgress(f, task)
    expect(detector(f).evaluate("scheduler", fence)).toEqual([
      { concernID: concern.concernID, ruleID: "wrong-direction", version: 2 },
    ])
    expect((await collect(f)).map((item) => item.concern!.concernID)).toEqual(
      replaced ? [] : [concern.concernID],
    )
    if (!replaced) {
      // Promised again on the runtime's own version: still the same concern.
      followUp(f, (await collect(f))[0]!.concern!, condition)
      f.clock.at += PROJECT_RECONCILIATION_INTERVAL_MS
      recordedCheck(f, task)
      expect(detector(f).evaluate("scheduler", fence)).toEqual([
        { concernID: concern.concernID, ruleID: "wrong-direction", version: 3 },
      ])
    }
  },
)

test("an Architect's concern under a rule's name returns beside that rule's own concern", async () => {
  const f = fixture()
  const task = runningTask(f, 1)
  const { fence } = f.reconciler("scheduler")
  const concern = manualConcern(f, task.attemptID, "no-file-changes")
  followUp(f, concern, condition)
  f.clock.at += PROJECT_RECONCILIATION_INTERVAL_MS
  for (let call = 0; call < 200; call++) recordedProgress(f, task)
  const recorded = detector(f).evaluate("scheduler", fence)
  expect(recorded.map((item) => item.ruleID)).toEqual(["no-file-changes", "no-file-changes"])
  expect(recorded.map((item) => item.concernID)).toContain(concern.concernID)
  expect(new Set(recorded.map((item) => item.concernID)).size).toBe(2)
  expect(detector(f).evaluate("scheduler", fence)).toEqual([])
})

test("a rule over one attempt does not follow up after another attempt replaced it", async () => {
  const f = fixture()
  const task = runningTask(f, 1)
  const { fence } = f.reconciler("scheduler")
  for (let call = 0; call < 200; call++) recordedProgress(f, task)
  expect(
    detector(f)
      .evaluate("scheduler", fence)
      .map((item) => item.ruleID),
  ).toEqual(["no-file-changes"])
  followUp(f, (await collect(f))[0]!.concern!, condition)
  f.clock.at += PROJECT_RECONCILIATION_INTERVAL_MS
  nextAttempt(f, task)
  expect(detector(f).evaluate("scheduler", fence)).toEqual([])
})

test("the longest condition an Architect can record returns without stopping the detector", async () => {
  const f = fixture()
  const grind = runningTask(f, 3)
  const { fence } = f.reconciler("scheduler")
  detector(f).evaluate("scheduler", fence)
  followUp(f, (await collect(f))[0]!.concern!, { kind: "condition", condition: "x".repeat(8_000) })
  setTokens(f, grind.attemptID, 0)
  f.clock.at += PROJECT_RECONCILIATION_INTERVAL_MS
  recordedCheck(f, grind)
  expect(detector(f).evaluate("scheduler", fence)).toHaveLength(1)
  expect((await collect(f))[0]!.concern!.line).toStartWith("Follow-up due: xxx")
})

test("Architect renewal does not invalidate a concern for the same worker attempt", async () => {
  const f = fixture()
  const grind = runningTask(f, 3)
  const { fence } = f.reconciler("scheduler")
  expect(detector(f).evaluate("scheduler", fence)).toHaveLength(1)
  f.store.atomic((db) => {
    db.query("UPDATE runner_plans SET owner=? WHERE id=?").run("architect-successor", grind.planID)
    db.query("UPDATE runner_attempts SET token_count=token_count*2 WHERE id=?").run(grind.attemptID)
  })
  expect(detector(f).evaluate("scheduler", fence)).toHaveLength(1)
})

test("the detector is idempotent across ticks and a reload, and an unanswered concern escalates once the measure doubles", async () => {
  const f = fixture()
  const grind = runningTask(f, 3)
  const { fence } = f.reconciler("scheduler")
  expect(detector(f).evaluate("scheduler", fence)).toHaveLength(1)
  // Same instance, a new instance on the same database (a reload), and a new process clock.
  const again = detector(f)
  expect(again.evaluate("scheduler", fence)).toEqual([])
  expect(again.evaluate("scheduler", fence)).toEqual([])
  expect(detector(f).evaluate("scheduler", fence)).toEqual([])
  const first = (await collect(f))[0]!
  expect(first.concern).toMatchObject({ version: 1 })
  expect(first.recommendation.action).toBe("steer")

  // Unanswered and the spend has not doubled: still one notice.
  const addTokens = (count: number) =>
    f.store.atomic((db) => {
      db.query("UPDATE runner_attempts SET token_count=token_count+? WHERE id=?").run(
        count,
        grind.attemptID,
      )
    })
  addTokens(30_000_000)
  expect(detector(f).evaluate("scheduler", fence)).toEqual([])

  // Doubled and still unanswered: a new version in stronger words, so the bundle key changes.
  addTokens(30_000_000)
  const escalated = detector(f).evaluate("scheduler", fence)
  expect(escalated).toMatchObject([{ ruleID: "verify-rounds-repeated", version: 2 }])
  const second = (await collect(f))[0]!
  expect(second.concern?.line).toStartWith("Escalated, still unanswered: now ")
  expect(second.concern?.line).toContain("after 120M tokens")
  expect(second.key).not.toBe(first.key)
  expect(second.recommendation.action).toBe("steer")
  // The escalation itself is recorded once, by this instance or a reloaded one.
  expect(detector(f).evaluate("scheduler", fence)).toEqual([])
  expect(detector(f).evaluate("scheduler", fence)).toEqual([])
})

test("a new attempt of the same task does not raise a task-wide concern again", async () => {
  const f = fixture()
  const grind = runningTask(f, 3)
  const { fence } = f.reconciler("scheduler")
  expect(detector(f).evaluate("scheduler", fence)).toHaveLength(1)
  f.store.atomic((db) => {
    db.query("UPDATE runner_attempts SET state='failed' WHERE id=?").run(grind.attemptID)
    db.query(
      `INSERT INTO runner_attempts(id,plan_id,project_directory,task_id,number,session_id,message_id,workspace,base_commit,artifact,policy,state,started_at,token_count)
       VALUES(?,?,?,?,2,?,?,?,?,NULL,'{}','running',?,0)`,
    ).run(
      crypto.randomUUID(),
      grind.planID,
      f.root,
      grind.taskID,
      "worker-two",
      "m-two",
      f.root,
      f.base,
      Date.now(),
    )
  })
  expect(detector(f).evaluate("scheduler", fence)).toEqual([])
  expect(await collect(f)).toHaveLength(0)
})

test("the detector never evaluates a takeover attempt: that is the Architect working", async () => {
  const f = fixture()
  const grind = runningTask(f, 3)
  f.store.atomic((db) => {
    db.query("UPDATE runner_attempts SET policy=? WHERE id=?").run(
      JSON.stringify({ takeover: { planID: grind.planID, reason: "finish it" } }),
      grind.attemptID,
    )
  })
  const { fence } = f.reconciler("scheduler")
  expect(detector(f).evaluate("scheduler", fence)).toEqual([])
  expect(await collect(f)).toEqual([])
})

test("the spend ceiling records a takeover concern past the ceiling and leaves the worker alone", async () => {
  const f = fixture()
  const calm = runningTask(f, 1)
  const { fence } = f.reconciler("scheduler")
  const ceiling = new RecoveryDetector({
    store: f.store,
    handoff: new HandoffStore(f.repository),
    now: () => f.clock.at,
    spendCeilingTokens: 10_000_000,
  })
  expect(ceiling.evaluate("scheduler", fence).map((c) => c.ruleID)).toEqual(["spend-ceiling"])
  const item = (await collect(f))[0]!
  expect(item.recommendation.action).toBe("takeover")
  expect(f.store.plan(calm.planID)!.state).toBe("running")
  expect(f.store.nodes(calm.planID).map((n) => n.state)).toEqual(["running"])
})

test("an edit outside the write scope is recorded as a concern with its paths, never a hold", async () => {
  const f = fixture()
  const { planID, taskID, attemptID } = runningTask(f, 0)
  f.store.atomic((db) => {
    const tool = (seq: number, operation: string, path: string) =>
      db
        .query(
          `INSERT INTO runner_progress(project_directory,project_id,plan_id,task_id,attempt_id,session_id,at,source,sources_json,kind,event_ids_json,call_id,dedupe_key,payload)
           VALUES(?,?,?,?,?,?,?,'t','[]','tool','[]',?,?,?)`,
        )
        .run(
          f.root,
          "project",
          planID,
          taskID,
          attemptID,
          `worker-${attemptID}`,
          seq,
          `call-${seq}`,
          `k${seq}`,
          JSON.stringify({ status: "completed", fileTargets: { operation, paths: [path] } }),
        )
    tool(1, "patch", "out1.txt")
    tool(2, "patch", "docs/outside.md")
    tool(3, "patch", "docs/also-outside.md")
    tool(4, "patch", "docs/third.md")
  })
  const { fence } = f.reconciler("scheduler")
  const recorded = detector(f).evaluate("scheduler", fence)
  expect(recorded.map((c) => c.ruleID)).toEqual(["out-of-scope-write"])
  const item = (await collect(f))[0]!
  expect(item.concern?.line).toBe(
    "edited outside the write scope: docs/also-outside.md, docs/outside.md, docs/third.md",
  )
  expect(item.recommendation.action).toBe("steer")
  expect(f.store.plan(planID)!.state).toBe("running")
})

test("93bb4046-1: every item of a long backlog is identified in the notice", () => {
  const item = (index: number) => ({
    key: `k${index}`,
    kind: "held-plan",
    planID: `plan-${String(index).padStart(3, "0")}-0000000000`,
    taskID: `task-${index}`,
    reference: `LZ-${index}`,
    title: "Fix the parser",
    state: "blocked",
    stateLabel: "Blocked",
    explanation: null,
    reason: "Dispatch failed",
    holdFamily: null,
    ageMs: 7_200_000,
    actions: ["retry"],
    reuse: {
      artifact: null,
      artifactInLanding: null,
      checksPassed: null,
      worktree: null,
      worker: "none",
    },
    recommendation: { action: "retry", because: "transient" },
  })
  const items = Array.from({ length: 61 }, (_, index) => item(index))
  const text = recoveryBundleText(
    JSON.stringify({
      status: "recovery-bundle",
      planID: items[0]!.planID,
      version: 1,
      raisedAt: 1_700_000_000_000,
      generation: 1,
      count: items.length,
      planIDs: items.map((entry) => entry.planID),
      staleAfterMs: RECOVERY_STALE_MS,
      replaces: null,
      items,
    }),
  )
  for (const entry of items) expect(text).toContain(entry.planID)
})

function seedVerification(
  f: ReturnType<typeof fixture>,
  planID: string,
  taskID: string,
  body: string,
) {
  f.store.atomic((db) =>
    db
      .query(
        "INSERT INTO runner_evidence(id,plan_id,task_id,attempt_id,assertion_id,kind,artifact,body,created_at) VALUES(?,?,?,NULL,NULL,'verification',?,?,?)",
      )
      .run(crypto.randomUUID(), planID, taskID, f.base, body, Date.now()),
  )
}

test("checks passed is folded from the recorded verifications of the artifact", async () => {
  const f = fixture()
  const failedNode = { state: "running", node: "failed", nodeReason: "Task exited 1" }
  const passing = f.plan(failedNode)
  const failing = f.plan(failedNode)
  const timedOut = f.plan(failedNode)
  const unrelated = f.plan(failedNode)
  const none = f.plan(failedNode)
  const garbage = f.plan(failedNode)
  for (const { planID } of [passing, failing, timedOut, unrelated, none, garbage])
    f.store.atomic((db) =>
      db.query("UPDATE runner_nodes SET artifact=? WHERE plan_id=?").run(f.base, planID),
    )
  const ok = JSON.stringify({ artifact: f.base, exitCode: 0, timedOut: false })
  seedVerification(f, passing.planID, passing.taskID, ok)
  seedVerification(f, passing.planID, passing.taskID, ok)
  seedVerification(f, failing.planID, failing.taskID, ok)
  seedVerification(
    f,
    failing.planID,
    failing.taskID,
    JSON.stringify({ artifact: f.base, exitCode: 1 }),
  )
  seedVerification(
    f,
    timedOut.planID,
    timedOut.taskID,
    JSON.stringify({ artifact: f.base, exitCode: 0, timedOut: true }),
  )
  seedVerification(
    f,
    unrelated.planID,
    unrelated.taskID,
    JSON.stringify({ artifact: "other", exitCode: 1 }),
  )
  seedVerification(f, garbage.planID, garbage.taskID, "not json")
  const items = await collect(f)
  const checks = (planID: string) =>
    items.find((item) => item.planID === planID && item.taskID)?.reuse.checksPassed
  expect(checks(passing.planID)).toBe(true)
  expect(checks(failing.planID)).toBe(false)
  expect(checks(timedOut.planID)).toBe(false)
  expect(checks(unrelated.planID)).toBeNull()
  expect(checks(none.planID)).toBeNull()
  expect(checks(garbage.planID)).toBeNull()
})

test("a collect tick reads no plan body for fresh plans and no evidence body at all", async () => {
  const f = fixture()
  const stale = f.plan({ state: "running", node: "failed", nodeReason: "Task exited 1" })
  f.store.atomic((db) => {
    db.query("UPDATE runner_nodes SET artifact=? WHERE plan_id=?").run(f.base, stale.planID)
  })
  seedVerification(
    f,
    stale.planID,
    stale.taskID,
    JSON.stringify({ artifact: f.base, exitCode: 0, log: "x".repeat(200_000) }),
  )
  for (let index = 0; index < 20; index++) {
    const fresh = f.plan({ state: "blocked", reason: "Dispatch failed" })
    f.touch(fresh.planID)
    f.store.atomic((db) =>
      db
        .query("UPDATE runner_plans SET body=json_set(body,'$.padding',?) WHERE id=?")
        .run("p".repeat(50_000), fresh.planID),
    )
  }
  const meter = meterReads(f.store)
  const items = await collect(f)
  meter.stop()
  expect(items.some((item) => item.planID === stale.planID)).toBe(true)
  // Stale plans load their own bodies; the twenty fresh padded bodies (1 MB) are never selected.
  expect(meter.of(/runner_plans/).bytes).toBeLessThan(60_000)
  expect(meter.of(/runner_evidence/).bytes).toBeLessThan(200)
})
