import { recordCompletedReview } from "../../test/integration-review/fixture.ts"
import { expect, test } from "bun:test"
import { git } from "./artifacts.ts"
import {
  cleanup,
  cleanupBlockedFixture,
  drive,
  fastTakeover,
  fixture,
  runPlan,
  TaskRuntime,
  useRuntimeFixtureCleanup,
} from "./runtime.fixture.ts"
import {
  forgetVerificationActivity,
  startVerificationActivity,
  verificationActivityKey,
} from "./verification-activities.ts"

useRuntimeFixtureCleanup()

type Fixture = ReturnType<typeof fixture>
const CADENCE = 5 * 60_000

/** A project with a second Architect, held plans for either owner, and their queue reviews. */
function twoOwners(options: Parameters<typeof fixture>[0] = {}) {
  const clock = { at: Date.now() }
  const f = fixture({
    delayed: true,
    independent: true,
    now: () => clock.at,
    taskFiles: [{ name: "a", path: "a.txt" }],
    ...options,
  })
  f.sessions.set("second", { ...structuredClone(f.sessions.get("owner")!), id: "second" })
  let count = 0
  const submit = (owner: string, overrides: Record<string, unknown> = {}) => {
    const name = `held${++count}`
    const task = f.createTask(name, `${name}.txt`)
    const input = { ...f.inputFor([task], { requestID: name }), ...overrides }
    return f.store.submit(input, owner).planID
  }
  const held = (owner: string, overrides: Record<string, unknown> = {}) => {
    const planID = submit(owner, overrides)
    f.store.atomic((db) =>
      db
        .query("UPDATE runner_plans SET state='blocked',reason='Dispatch failed' WHERE id=?")
        .run(planID),
    )
    return planID
  }
  const reviews = (owner: string) =>
    f.notifications.filter(
      (notice) => notice.sessionID === owner && notice.text.includes('"status":"queue-review"'),
    )
  /** The waits of one owner's newest review, in their recorded order. */
  const waiting = (owner: string) =>
    f.store.repository
      .read((db) =>
        db
          .query<{ payload: string }, [string]>(
            `SELECT payload FROM runner_outbox WHERE session_id=?
               AND json_extract(payload,'$.status')='queue-review' ORDER BY rowid DESC LIMIT 1`,
          )
          .all(owner),
      )
      .flatMap((row) =>
        (JSON.parse(row.payload).waiting as { planID: string }[]).map((wait) => wait.planID),
      )
  return { f, clock, submit, held, reviews, waiting }
}

function consume(f: Fixture, sessionID: string) {
  const session = f.sessions.get(sessionID)!
  for (const entry of f.inbox.get(sessionID) ?? [])
    session.messages.push({
      id: entry.id,
      type: "synthetic",
      text: "Queue review",
      metadata: entry.metadata,
    })
  f.inbox.set(sessionID, [])
  session.busy = false
}

test("a refused integration leaves accepted work reviewable and a corrected call starts cleanup", async () => {
  const t = twoOwners({ commit: true })
  const f = t.f
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(planID)[0]!
  f.completeWorker(attempt.session_id)
  await drive(f.runtime, 6)
  const accepted = f.store.plan(planID)!
  expect(accepted.state).toBe("accepted")
  const attempts = structuredClone(f.store.attempts(planID))
  consume(f, "owner")
  t.clock.at += CADENCE

  await expect(
    f.runtime.command({ requestID: "missing-target", planID, action: "integrated" }, "owner"),
  ).rejects.toThrow("Integration requires a reviewed target branch")
  expect(f.store.plan(planID)?.state).toBe("accepted")
  await f.runtime.tick()
  await f.runtime.tick()
  expect(t.reviews("owner").at(-1)?.resume).toBe(true)
  expect(t.waiting("owner")).toContain(planID)
  expect(f.store.attempts(planID)).toEqual(attempts)

  const targetBranch = git(f.root, ["branch", "--show-current"])
  git(f.root, ["merge", "--ff-only", accepted.artifact!])
  await recordCompletedReview(f.store, { planID, artifact: accepted.artifact!, targetBranch })
  const result = await f.runtime.command(
    {
      requestID: "reviewed-target",
      planID,
      action: "integrated",
      artifact: accepted.artifact!,
      targetBranch,
      reason: "Reviewed and merged accepted work.",
    },
    "owner",
  )
  expect(result).toMatchObject({ status: "cleanup-requested" })
  expect(f.store.plan(planID)?.state).toBe("cleaning")
  expect(f.store.attempts(planID)).toEqual(attempts)
})

for (const [condition, set] of [
  ["busy", { busy: true }],
  ["asking a question", { pendingForms: 1 }],
  ["waiting for a permission", { pendingPermissions: 1 }],
] as const)
  test(`an owner that is ${condition} is left alone and does not keep another owner's work waiting`, async () => {
    const t = twoOwners()
    t.held("owner")
    const other = t.held("second")
    Object.assign(t.f.sessions.get("owner")!, set)
    await t.f.runtime.tick()
    expect(t.reviews("owner")).toEqual([])
    expect(t.reviews("second")).toHaveLength(1)
    expect(t.waiting("second")).toEqual([other])
    consume(t.f, "second")
    t.clock.at += CADENCE - 1
    await t.f.runtime.tick()
    expect(t.reviews("second")).toHaveLength(1)
    t.clock.at += 1
    await t.f.runtime.tick()
    await t.f.runtime.tick()
    expect(t.reviews("second")).toHaveLength(1)
    expect(t.reviews("owner")).toEqual([])
    // The first owner is asked as soon as it is available.
    Object.assign(t.f.sessions.get("owner")!, {
      busy: false,
      pendingForms: 0,
      pendingPermissions: 0,
    })
    await t.f.runtime.tick()
    expect(t.reviews("owner")).toHaveLength(1)
    expect(t.reviews("second")).toHaveLength(1)
  })

test("one owner's waits stay in one review, in priority order, and each owner sees its own", async () => {
  const t = twoOwners()
  const low = t.held("owner", { priority: 3 })
  const theirs = t.held("second", { priority: 2 })
  const high = t.held("owner", { priority: 1 })
  await t.f.runtime.tick()
  await t.f.runtime.tick()
  expect(t.reviews("owner")).toHaveLength(1)
  expect(t.reviews("second")).toHaveLength(1)
  expect(t.waiting("owner")).toEqual([high, low])
  expect(t.waiting("second")).toEqual([theirs])
})

test("a consumed review is not repeated until the plan changes", async () => {
  const t = twoOwners()
  const planID = t.held("owner")
  await t.f.runtime.tick()
  expect(t.reviews("owner")).toHaveLength(1)

  consume(t.f, "owner")
  t.clock.at += CADENCE
  await t.f.runtime.tick()
  expect(t.reviews("owner")).toHaveLength(1)

  t.f.store.atomic((db) =>
    db.query("UPDATE runner_plans SET version=version+1 WHERE id=?").run(planID),
  )
  await t.f.runtime.tick()
  expect(t.reviews("owner")).toHaveLength(2)
})

test("a review whose native delivery is missing is retried", async () => {
  const t = twoOwners()
  t.held("owner")
  await t.f.runtime.tick()
  expect(t.reviews("owner")).toHaveLength(1)

  t.f.inbox.set("owner", [])
  t.clock.at += 1
  await t.f.runtime.tick()
  expect(t.reviews("owner")).toHaveLength(1)

  t.clock.at += CADENCE - 1
  await t.f.runtime.tick()
  expect(t.reviews("owner")).toHaveLength(2)
})

test("a delivered legacy review stays quiet while the Architect waits for input", async () => {
  const t = twoOwners()
  t.held("owner")
  await t.f.runtime.tick()
  expect(t.reviews("owner")).toHaveLength(1)

  t.f.sessions.get("owner")!.pendingForms = 1
  t.clock.at += CADENCE
  await t.f.runtime.tick()
  expect(t.reviews("owner")).toHaveLength(1)
})

test("a combined review observes the native carrier instead of its merged row", async () => {
  const t = twoOwners()
  const planID = t.held("owner")
  await t.f.runtime.tick()
  const first = t.reviews("owner")[0]!
  consume(t.f, "owner")
  t.f.store.atomic((db) =>
    db.query("UPDATE runner_plans SET version=version+1 WHERE id=?").run(planID),
  )
  const prior = t.f.store.outboxRowByMessage("owner", first.id)!
  const waiting = (JSON.parse(prior.payload) as { waiting: unknown[] }).waiting
  const journal = Reflect.get(t.f.runtime, "journal") as {
    outcome(id: string, payload: unknown, resume: boolean): void
  }
  journal.outcome(planID, { status: "queue-review", waiting }, true)
  journal.outcome(planID, { status: "blocked", reason: "combined" }, true)
  const delivery = Reflect.get(t.f.runtime, "outcomeDelivery") as {
    deliver(fence: number): Promise<boolean>
  }
  await delivery.deliver(t.f.store.claim(t.f.runtime.owner)!)
  expect(t.reviews("owner")).toHaveLength(2)
  consume(t.f, "owner")

  t.clock.at += CADENCE
  await t.f.runtime.tick()
  expect(t.reviews("owner")).toHaveLength(2)
})

test("changed waits create the next review and unpause does not repeat it", async () => {
  const t = twoOwners()
  const first = t.held("owner")
  await t.f.runtime.tick()
  expect(t.reviews("owner")).toHaveLength(1)

  consume(t.f, "owner")
  const second = t.held("owner")
  t.clock.at += CADENCE
  await t.f.runtime.tick()
  expect(t.reviews("owner")).toHaveLength(2)
  expect(t.waiting("owner")).toEqual([first, second])

  await t.f.runtime.command(
    { requestID: "pause-review", planID: second, action: "pause", reason: "Pause review" },
    "owner",
  )
  t.clock.at += CADENCE
  await t.f.runtime.tick()
  expect(t.reviews("owner")).toHaveLength(2)

  await t.f.runtime.command(
    { requestID: "unpause-review", planID: second, action: "unpause" },
    "owner",
  )
  await t.f.runtime.tick()
  expect(t.reviews("owner")).toHaveLength(2)
})

test("a delivered review follows its replacement recipient after restart and respects queued ownership", async () => {
  const t = twoOwners()
  const planID = t.held("owner")
  await t.f.runtime.tick()
  expect(t.reviews("owner")).toHaveLength(1)
  const firstReview = t.reviews("owner")[0]!
  const firstRow = t.f.store.outboxRowByMessage("owner", firstReview.id)!
  expect(firstRow.state).toBe("delivered")

  // Leave an unrelated queued input beside the delivered review. Only the ledger's exact message
  // ID and ownership metadata may be cancelled when the new Architect receives the next review.
  const foreign = { id: "msg_foreign", type: "user", delivery: "queue" }
  t.f.inbox.set("owner", [...(t.f.inbox.get("owner") ?? []), foreign])
  t.f.sessions.get("second")!.activityAt = t.clock.at - 1_000
  expect(t.f.store.adoptPlanOwner(planID, "owner", "second")).toBe(true)

  t.f.store.setArchitectContact("paused", "operator")
  await t.f.runtime.stop()
  t.f.store.atomic((db) => db.query("DELETE FROM runner_leases").run())
  const reloaded = new TaskRuntime(t.f.store, t.f.host, "project", undefined, {
    autoResumeInterrupted: false,
    now: () => t.clock.at,
  })
  cleanup.push(() => reloaded.stop())

  t.clock.at += CADENCE
  await drive(reloaded, 3)
  expect(t.reviews("second")).toEqual([])
  expect(t.f.notifications).toHaveLength(1)

  t.f.store.setArchitectContact("enabled", "")
  await drive(reloaded, 3)
  const replacementReviews = t.reviews("second")
  expect(replacementReviews).toHaveLength(1)
  expect(replacementReviews[0]!.id).not.toBe(firstReview.id)
  expect(t.reviews("owner")).toHaveLength(1)
  expect(t.f.events.filter((event) => event === `cancel:${firstReview.id}`)).toHaveLength(1)
  expect(t.f.inbox.get("owner")).toEqual([foreign])
  expect(t.f.inbox.get("second")?.map((entry) => entry.id)).toEqual([replacementReviews[0]!.id])

  // The current recipient already has this equivalent review queued, so another cadence does not
  // produce another native message or cancellation.
  t.clock.at += CADENCE
  await drive(reloaded, 3)
  expect(t.reviews("second")).toHaveLength(1)
  expect(t.f.events.filter((event) => event === `cancel:${firstReview.id}`)).toHaveLength(1)
})

test("an owner whose session cannot be read does not keep another owner's work waiting", async () => {
  const t = twoOwners()
  const other = t.held("second")
  const broken = t.held("owner", { priority: 1 })
  // The review reads the owner last: the plan's own step has already used its earlier reads.
  const session = t.f.host.session
  let reading = false
  const review = Reflect.get(t.f.runtime, "queueReview") as {
    requestQueueReview: (...args: unknown[]) => Promise<void>
  }
  const request = review.requestQueueReview.bind(review)
  review.requestQueueReview = async (...args) => {
    reading = true
    await request(...args).finally(() => (reading = false))
  }
  t.f.host.session = async (id, options) => {
    if (reading && id === "owner") throw new Error("session read failed")
    return session(id, options)
  }
  await t.f.runtime.tick().catch(() => {})
  expect(t.f.store.plan(broken)!.state).toBe("blocked")
  expect(t.waiting("second")).toEqual([other])
  t.f.host.session = session
  await t.f.runtime.tick()
  expect(t.waiting("owner")).toEqual([broken])
})

test("a project pause asks no owner", async () => {
  const t = twoOwners()
  t.held("owner")
  t.held("second")
  t.f.store.effectiveDispatchPause = () => ({ reason: "Project paused", untilPlans: [] })
  await t.f.runtime.tick()
  t.clock.at += CADENCE
  await t.f.runtime.tick()
  expect([...t.reviews("owner"), ...t.reviews("second")]).toEqual([])
})

test("pausing one owner's cleanup-blocked plan leaves another owner's review visible", async () => {
  const { f, planID } = await cleanupBlockedFixture()
  f.sessions.set("second", { ...structuredClone(f.sessions.get("owner")!), id: "second" })
  const task = f.createTask("second-owner", "second-owner.txt")
  const other = f.store.submit(
    f.inputFor([task], { requestID: "second-owner-held-plan" }),
    "second",
  )
  f.store.atomic((db) =>
    db
      .query("UPDATE runner_plans SET state='blocked',reason='Dispatch failed' WHERE id=?")
      .run(other.planID),
  )
  const reviews = (owner: string) =>
    f.notifications.filter(
      (notice) => notice.sessionID === owner && notice.text.includes('"status":"queue-review"'),
    )
  const ownerReviewCount = reviews("owner").length

  await f.runtime.command(
    {
      requestID: "pause-only-retained-owner",
      planID,
      action: "pause",
      reason: "Keep this cleanup review quiet",
    },
    "owner",
  )
  await f.runtime.tick()

  expect(f.store.plan(planID)?.state).toBe("cleanup-blocked")
  expect(f.store.dispatchPause(planID)?.reason).toBe("Keep this cleanup review quiet")
  expect(reviews("owner")).toHaveLength(ownerReviewCount)
  expect(reviews("second")).toHaveLength(1)
  expect(reviews("second")[0]?.text).toContain(other.planID)
  expect(reviews("second")[0]?.text).not.toContain(planID)
})

test("another owner's unrelated worker does not hold a review; the worker a wait depends on does", async () => {
  const t = twoOwners()
  const planID = t.f.receipt.planID
  await runPlan(t.f)
  await t.f.runtime.tick()
  const worker = t.f.store.attempts(planID)[0]!
  expect(t.f.sessions.get(worker.session_id)!.busy).toBe(true)
  // Two queued plans of the second owner: one waits on the busy work, through a chain.
  const middle = t.submit("second", { afterPlans: [planID] })
  const last = t.submit("second", { afterPlans: [middle] })
  for (const id of [middle, last])
    await t.f.runtime.command({ requestID: `run-${id}`, planID: id, action: "run" }, "second")
  await t.f.runtime.tick()
  expect(t.reviews("second")).toEqual([])
  // Held on something else: the first owner's busy worker is no reason to wait.
  const idle = t.submit("second")
  const prerequisite = t.submit("second", { draft: true })
  t.f.store.atomic((db) => {
    db.query("UPDATE runner_plans SET state='cancelled' WHERE id IN (?,?)").run(middle, last)
    db.query("UPDATE runner_plans SET body=json_set(body,'$.afterPlans',json(?)) WHERE id=?").run(
      JSON.stringify([prerequisite]),
      idle,
    )
  })
  await t.f.runtime.command({ requestID: `run-${idle}`, planID: idle, action: "run" }, "second")
  await t.f.runtime.tick()
  expect(t.f.sessions.get(worker.session_id)!.busy).toBe(true)
  expect(t.waiting("second")).toEqual([idle])
  expect(t.reviews("owner")).toEqual([])
})

/** A check of `planID` that runs until the returned function ends it. */
function runningCheck(f: Fixture, planID: string) {
  const { promise, resolve } = Promise.withResolvers<void>()
  const key = verificationActivityKey(f.repository.path, `check-${planID}`)
  const { activity } = startVerificationActivity({
    databasePath: f.repository.path,
    key,
    identity: planID,
    owner: "test",
    metadata: { projectDirectory: f.root, planID },
    run: () => promise,
  })
  return async () => {
    resolve()
    await activity.settled
    forgetVerificationActivity(key, planID)
  }
}

test("an idle Architect is asked to finish its takeover while its worker on another plan stays busy", async () => {
  // The takeover's stop window needs a moving clock; the review cadence is added to it.
  let cadence = 0
  const t = twoOwners({ takeover: fastTakeover, now: () => Date.now() + cadence })
  const { f } = t
  const takenPlan = f.receipt.planID
  const otherPlan = t.submit("owner")
  await runPlan(f)
  await runPlan(f, otherPlan, "run-other")
  await drive(f.runtime, 2)
  const worker = f.store.attempts(takenPlan)[0]!
  const other = f.store.attempts(otherPlan)[0]!
  const otherBusy = () => f.sessions.get(other.session_id)!.busy
  // A plain queued wait on that busy worker has nothing for the Architect to do.
  const queued = t.submit("owner", { afterPlans: [otherPlan] })
  await runPlan(f, queued, "run-queued")
  await drive(f.runtime, 3)
  expect(otherBusy()).toBe(true)
  expect(t.reviews("owner")).toEqual([])

  const owner = f.sessions.get("owner")!
  owner.busy = true
  expect(
    await f.runtime.takeover({ attemptID: worker.id, reason: "Finish it" }, "owner"),
  ).toMatchObject({ status: "taken-over" })
  await drive(f.runtime, 3)
  expect(t.reviews("owner")).toEqual([])
  owner.busy = false
  owner.pendingForms = 1
  await drive(f.runtime, 3)
  expect(t.reviews("owner")).toEqual([])
  owner.pendingForms = 0
  const effectiveDispatchPause = f.store.effectiveDispatchPause
  f.store.effectiveDispatchPause = () => ({ reason: "Project paused", untilPlans: [] })
  await drive(f.runtime, 3)
  expect(t.reviews("owner")).toEqual([])
  f.store.effectiveDispatchPause = effectiveDispatchPause
  const endSame = runningCheck(f, takenPlan)
  for (let tick = 0; tick < 3; tick++) await f.runtime.tick()
  expect(t.reviews("owner")).toEqual([])
  await endSame()

  // A check of the other plan and its busy worker are not this takeover's work.
  const endOther = runningCheck(f, otherPlan)
  for (let tick = 0; tick < 3; tick++) await f.runtime.tick()
  expect(t.reviews("owner")).toHaveLength(1)
  expect(t.reviews("owner")[0]!.text).toContain(takenPlan)
  await endOther()
  await drive(f.runtime, 3)
  expect(t.reviews("owner")).toHaveLength(1)
  consume(f, "owner")
  cadence += CADENCE
  await drive(f.runtime, 2)
  expect(t.reviews("owner")).toHaveLength(1)
  expect(otherBusy()).toBe(true)
  expect(f.store.attempts(otherPlan)).toHaveLength(1)
})
