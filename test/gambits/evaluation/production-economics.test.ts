import { expect, test } from "bun:test"
import { economicFixture, nativeMeasurements, workerOutcome } from "./economics.fixture.ts"
import { quoteIndex } from "./prices.fixture.ts"
import { evaluationPage } from "../../../src/gambits/evaluation/records.ts"
import { reconcileEvaluation, reviewDataKey } from "../../../src/gambits/evaluation/collect.ts"
import { callContext } from "../delivery/fixture.ts"
import { Effect } from "effect"
import { refreshBuilderSources } from "../../../src/gambits/evaluation/accounting-sources.ts"
import { addOutboxReceipt } from "../../../src/runner/store.ts"

function latest(f: Awaited<ReturnType<typeof economicFixture>>) {
  const rows = f.repository.read((db) =>
    db
      .query<{ summary_json: string }, [string]>(
        "SELECT summary_json FROM gambit_evaluations WHERE candidate_id=? ORDER BY sequence DESC LIMIT 1",
      )
      .get(f.candidate.id),
  )
  return JSON.parse(rows!.summary_json) as {
    decision: string
    economics: {
      money: { supportedImprovement: boolean } | null
      effort: { supportedImprovement: boolean } | null
    }
    counts: { treatment: { moneyKnown: number; failure: number }; control: { failure: number } }
  }
}

test("ordinary owned native measurements flow through Models, collector, immutable sources and SQL to cost-only eligibility", async () => {
  const f = await economicFixture("cost")
  await reconcileEvaluation(f.repository, f.projectKey, Date.now(), f.readIndex)
  expect(latest(f).counts.treatment.moneyKnown).toBe(0)
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("candidate")
  await f.reconcile()
  expect(latest(f)).toMatchObject({
    decision: "cost-only",
    counts: { treatment: { moneyKnown: 80, failure: 1 }, control: { failure: 1 } },
    economics: { money: { supportedImprovement: true } },
  })
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("active")
  expect(new Set(f.attempts.map((attempt) => attempt.workspace)).size).toBe(160)
  const fact = f.repository.read((db) =>
    db
      .query<{ fact_json: string }, [string]>(
        `SELECT f.fact_json FROM gambit_observation_current c JOIN gambit_observation_facts f ON f.sequence=c.sequence
     WHERE c.candidate_id=? ORDER BY f.sequence LIMIT 1`,
      )
      .get(f.candidate.id)!,
  )
  expect(JSON.parse(fact.fact_json)).toMatchObject({
    money: { delivery: 0, research: 0, revision: 0, initializationUnits: 80 },
    accounting: { cohortUnits: 80, exposedCandidates: 1 },
  })
  expect(
    f.repository.read(
      (db) =>
        db
          .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM gambit_observation_accounting")
          .get()!.n,
    ),
  ).toBeGreaterThan(160)
  const allocated = f.repository.read(
    (db) =>
      db
        .query<{ total: number }, [string]>(
          `SELECT SUM(1.0*json_extract(f.fact_json,'$.money.initialization')/
       json_extract(f.fact_json,'$.money.initializationUnits')) AS total
     FROM gambit_observation_current c JOIN gambit_observation_facts f ON f.sequence=c.sequence
     WHERE c.candidate_id=?`,
        )
        .get(f.candidate.id)!.total,
  )
  expect(allocated).toBeCloseTo(84, 10)
  const evidence = await Effect.runPromise(
    f.tools.get("lz-read-gambit")!.execute(
      {
        candidateID: f.candidate.id,
        taskID: f.attempts[0]!.task_id,
      },
      callContext(),
    ),
  )
  expect(JSON.parse(String(evidence.content))).toMatchObject({
    observations: expect.arrayContaining([
      expect.objectContaining({ sequence: expect.any(Number) }),
    ]),
    accounting: expect.arrayContaining([
      expect.objectContaining({ source: expect.objectContaining({ money: 84 }) }),
    ]),
    nextAccountingAfter: null,
  })
  const before = evaluationPage(f.repository, f.candidate.id)
  await f.reconcile()
  expect(evaluationPage(f.repository, f.candidate.id)).toEqual(before)
  for (let i = 0; i < 2; i++)
    await reconcileEvaluation(f.repository, f.projectKey, Date.now(), async (routes, signal) => {
      const state = await f.readIndex(routes, signal)
      return routes[0]?.usage?.uncachedInput?.value === 30
        ? { ...state, marketBasis: "different-market-epoch" }
        : state
    })
  expect(latest(f)).toMatchObject({ decision: "unresolved", economics: { money: null } })
  await f.reconcile()
  expect(latest(f).decision).toBe("cost-only")
  // A newly missing published completion price is not a zero price; active
  // effort remains independently measured.
  const missingPrice = quoteIndex()
  for (const pin of missingPrice.pins) pin.rates.completion = null
  f.reprice(missingPrice)
  await refreshBuilderSources(
    f.repository,
    f.projectKey,
    f.readIndex,
    new AbortController().signal,
    Date.now(),
  )
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("active")
  const stale = await f.taskAndAttempt("stale-active")
  expect(String((await f.fetch(stale)).content)).not.toContain("Applicable Gambit (advisory)")
  await f.reconcile()
  expect(latest(f)).toMatchObject({ decision: "unresolved", economics: { money: null } })
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("candidate")
  expect(evaluationPage(f.repository, f.candidate.id)[0]).toEqual(before[0]!)
  f.reprice(quoteIndex())
  const late = await f.taskAndAttempt(
    "late-pending",
    "lazers-implementor",
    "with",
    "owner",
    "isolated",
  )
  await f.fetch(late)
  await f.reconcile()
  expect(latest(f).decision).toBe("unresolved")
  const amortization = f.repository.read(
    (db) =>
      db
        .query<{ units: number }, [string]>(
          `SELECT json_extract(f.fact_json,'$.money.initializationUnits') AS units
     FROM gambit_observation_current c JOIN gambit_observation_facts f ON f.sequence=c.sequence
     WHERE c.candidate_id=? ORDER BY f.sequence LIMIT 1`,
        )
        .get(f.candidate.id)!.units,
  )
  expect(amortization).toBe(81)
})

test("full ordinary active-span accounting supports effort-only; overhead can independently rule out both benefits", async () => {
  const f = await economicFixture("effort")
  await f.reconcile()
  expect(latest(f).decision).toBe("effort-only")
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("active")
  // A failed review and its unchanged successful retry both retain their spend.
  const reviewKey = reviewDataKey(f.repository, f.projectKey, "same-inventory")
  for (const failed of [true, false]) {
    const run = f.gambits.createRun({
      projectKey: f.projectKey,
      inventoryID: f.run.inventoryID,
      purpose: "review",
      parentSessionID: "owner",
      sessionID: `review-${failed}`,
      messageID: `input-${failed}`,
      inputHash: "same-rewrite",
      route: f.run.route,
      inventorySpan: { startedAt: 0, endedAt: 0 },
    })
    f.gambits.moveRun(run.id, "waiting-capacity", {})
    f.gambits.moveRun(run.id, "creating", {})
    f.gambits.moveRun(run.id, "running", {})
    nativeMeasurements(f.repository, run.sessionID, run.messageID, {
      input: 10,
      duration: 10,
      builder: true,
    })
    f.gambits.moveRun(run.id, failed ? "failed" : "completed", {})
  }
  nativeMeasurements(f.repository, "owner", "all-reports", {
    input: 2,
    duration: 4,
    parentID: null,
    reportChildren: [f.run.sessionID, "review-true", "review-false"],
  })
  await f.reconcile()
  expect(latest(f).decision).toBe("effort-only")
  const reviews = f.repository.read(
    (db) =>
      db
        .query<{ total: number }, [string]>(
          `SELECT SUM(json_extract(f.fact_json,'$.money.review')) AS total
     FROM gambit_observation_current c JOIN gambit_observation_facts f ON f.sequence=c.sequence
     WHERE c.candidate_id=?`,
        )
        .get(f.candidate.id)!.total,
  )
  expect(reviews).toBeCloseTo(46, 10)
  expect(reviewDataKey(f.repository, f.projectKey, "same-inventory")).toBe(reviewKey)
  // Late corrected Builder measurement: all research/revision/failed work is
  // allocated once over the 80 already observed exposed units, not future work.
  nativeMeasurements(f.repository, f.run.sessionID, f.run.messageID, {
    input: 100000,
    duration: 100000,
    builder: true,
  })
  await f.reconcile()
  expect(latest(f).decision).toBe("no-benefit")
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("retired")
})

test("shared input, absent categories, auxiliary mismatches and failed-call gaps invalidate actual collected observations", async () => {
  const f = await economicFixture("cost")
  const first = f.attempts[0]!
  const parent = f.runner.plan(first.plan_id)!.owner
  for (const issue of [
    { shared: true },
    { missing: true },
    { auxiliary: 7 },
    { retry: true },
    { failed: true },
  ]) {
    nativeMeasurements(f.repository, first.session_id, first.message_id, {
      input: 10,
      duration: 40,
      parentID: parent,
      ...issue,
    })
    await f.reconcile()
    expect(latest(f).decision).toBe("unresolved")
    expect(f.gambits.candidate(f.candidate.id)?.state).toBe("candidate")
  }
  nativeMeasurements(f.repository, first.session_id, first.message_id, {
    input: 10,
    duration: 40,
    parentID: parent,
  })
  nativeMeasurements(f.repository, "owner", "init-report", {
    input: 2,
    duration: 4,
    reportChildren: [f.run.sessionID],
    parentID: null,
    shared: true,
  })
  await f.reconcile()
  expect(latest(f).decision).toBe("unresolved")
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("candidate")
})

test("separately routed native outcome spend is charged once, and pending or changed ownership stays unknown", async () => {
  const f = await economicFixture("cost")
  const attempt = f.attempts[2]!
  const target = "different-report-only-architect"
  workerOutcome(f.repository, attempt, target, false)
  await f.reconcile()
  expect(latest(f).decision).toBe("unresolved")

  const outcomeNotice = workerOutcome(f.repository, attempt, target, true)
  await f.reconcile()
  expect(latest(f).decision).toBe("unresolved") // host admission is not model completion
  const readMoney = () =>
    f.repository.read(
      (db) =>
        db
          .query<{ money: number | null }, [string]>(
            `SELECT s.money FROM gambit_economic_current c JOIN gambit_economic_sources s
         ON c.sequence=s.sequence WHERE c.operation_key=?`,
          )
          .get(`worker-reports:${attempt.task_id}:${target}`)?.money,
    )
  nativeMeasurements(f.repository, target, outcomeNotice.lazersMessageID, {
    input: 2,
    duration: 4,
    outcomeNotice,
    parentID: null,
  })
  await f.reconcile()
  expect(readMoney()).toBe(6)
  expect(latest(f).decision).toBe("cost-only")

  f.repository.atomic((db) => {
    db.query(
      `INSERT INTO runner_outbox(id,plan_id,session_id,message_id,payload,state,resume)
       VALUES('merged-notice',?,?,'merged-message','{}','delivered',1)`,
    ).run(attempt.plan_id, target)
    addOutboxReceipt(db, "merged-notice", {
      kind: "merged-into-notice",
      byOutboxID: outcomeNotice.lazersOutboxID,
    })
  })
  await f.reconcile()
  expect(latest(f).decision).toBe("unresolved")
  f.repository.atomic((db) =>
    addOutboxReceipt(db, outcomeNotice.lazersOutboxID, {
      kind: "host-admitted",
      sessionID: target,
      coalescedOutboxIDs: ["merged-notice", outcomeNotice.lazersOutboxID],
    }),
  )
  await f.reconcile()
  expect(readMoney()).toBe(6)
  expect(latest(f).decision).toBe("cost-only")

  nativeMeasurements(f.repository, target, outcomeNotice.lazersMessageID, {
    input: 2,
    duration: 4,
    outcomeNotice: { ...outcomeNotice, lazersPlanID: "different-plan" },
    parentID: null,
  })
  await f.reconcile()
  expect(readMoney()).toBeNull()
  expect(latest(f).decision).toBe("unresolved")
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("candidate")
})
