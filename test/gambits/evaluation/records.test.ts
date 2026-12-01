import { expect, test } from "bun:test"
import { fixture } from "../delivery/fixture.ts"
import { observeIn, evaluateIn, evaluationPage } from "../../../src/gambits/evaluation/records.ts"
import { reconcileEvaluation } from "../../../src/gambits/evaluation/collect.ts"
import { Observation } from "../../../src/gambits/evaluation/contract.ts"
import { candidatePage, deliveryPage } from "../../../src/gambits/delivery/records.ts"
import { recordRegression } from "../../../src/gambits/evaluation/regression.ts"
import { prepareRepairGambits } from "../../../src/gambits/delivery/repair.ts"

function observed(
  candidateID: string,
  i: number,
  arm: "with" | "without",
  outcome: "success" | "failure",
) {
  return Observation.parse({
    candidateID,
    unitID: `${arm}-${i}`,
    context: "matched-context",
    source: `${arm}-${i}-original`,
    arm,
    outcome,
    design: "randomized-v2",
    recurrence: null,
    money: null,
    effort: null,
  })
}

test("atomic XState evaluation retains exact fact versions, late corrections retire and retired revisions never revive", async () => {
  const f = await fixture()
  f.repository.atomic((db) => {
    for (let i = 0; i < 200; i++) {
      observeIn(db, observed(f.candidate.id, i, "with", i < 160 ? "success" : "failure"), 1)
      observeIn(db, observed(f.candidate.id, i, "without", i < 100 ? "success" : "failure"), 1)
    }
    expect(evaluateIn(db, f.candidate.id, "matched-context", 2)?.decision).toBe("improving")
  })
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("active")
  const initial = evaluationPage(f.repository, f.candidate.id)
  expect(initial).toHaveLength(1)
  expect(initial[0]).toMatchObject({ from: "candidate", to: "active" })
  f.repository.atomic((db) => {
    for (let i = 0; i < 200; i++) {
      const fact = observed(f.candidate.id, i, "with", i < 40 ? "success" : "failure")
      observeIn(db, { ...fact, source: `${fact.source}-corrected` }, 3)
    }
    expect(evaluateIn(db, f.candidate.id, "matched-context", 4)?.decision).toBe("harmful")
  })
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("retired")
  expect(candidatePage(f.repository, f.projectKey)).toHaveLength(0)
  expect(evaluationPage(f.repository, f.candidate.id)[0]).toEqual(initial[0]!)
  f.repository.atomic((db) => {
    for (let i = 0; i < 200; i++) {
      const fact = observed(f.candidate.id, i, "with", i < 160 ? "success" : "failure")
      observeIn(db, { ...fact, source: `${fact.source}-restored` }, 5)
    }
    evaluateIn(db, f.candidate.id, "matched-context", 6)
  })
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("retired")
  expect(evaluationPage(f.repository, f.candidate.id).at(-1)).toMatchObject({ to: "retired" })
  expect(() => f.repository.atomic((db) => db.exec("DELETE FROM gambit_evaluations"))).toThrow(
    "immutable",
  )
  expect(
    f.repository.read(
      (db) =>
        db
          .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM gambit_evaluation_sources")
          .get()!.count,
    ),
  ).toBe(1200)
})

test("a failed evaluation transaction cannot partially retire or append evidence", async () => {
  const f = await fixture()
  expect(() =>
    f.repository.atomic((db) => {
      observeIn(db, observed(f.candidate.id, 1, "with", "failure"), 1)
      evaluateIn(db, f.candidate.id, "matched-context", 2)
      throw new Error("interrupted transaction")
    }),
  ).toThrow("interrupted transaction")
  expect(evaluationPage(f.repository, f.candidate.id)).toHaveLength(0)
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("candidate")
})

test("an unrelated unresolved context and a later active use do not erase matched evidence", async () => {
  const f = await fixture()
  f.repository.atomic((db) => {
    for (let i = 0; i < 80; i++) {
      observeIn(db, observed(f.candidate.id, i, "with", "success"), 1)
      observeIn(db, observed(f.candidate.id, i, "without", "failure"), 1)
    }
    expect(evaluateIn(db, f.candidate.id, "matched-context", 2)?.decision).toBe("improving")
    const other = observed(f.candidate.id, 100, "with", "failure")
    observeIn(db, { ...other, context: "different gates" }, 3)
    expect(evaluateIn(db, f.candidate.id, "different gates", 4)?.decision).toBe("unresolved")
    observeIn(db, { ...other, unitID: "active-use", design: "active-use", outcome: "pending" }, 5)
    expect(evaluateIn(db, f.candidate.id, "matched-context", 6)?.decision).toBe("improving")
  })
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("active")
})

test("production receipt reconciliation is idempotent, pending/missing native outcome stays unresolved", async () => {
  const f = await fixture()
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const attempt = await f.taskAndAttempt()
  await f.fetch(attempt)
  expect(await reconcileEvaluation(f.repository, f.projectKey, 1)).toBe(true)
  const changes = () =>
    f.repository.read((db) => db.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n)
  const before = changes()
  expect(await reconcileEvaluation(f.repository, f.projectKey, 2)).toBe(false)
  expect(changes()).toBe(before)
  expect(evaluationPage(f.repository, f.candidate.id)).toHaveLength(1)
  expect(evaluationPage(f.repository, f.candidate.id)[0]!.summary).toMatchObject({
    decision: "unresolved",
    economics: { money: null, effort: null },
  })
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("candidate")
  expect(deliveryPage(f.repository, f.projectKey)).toHaveLength(1)
})

test("explicit attributed failed-check regression retires atomically without rewriting current task or delivery history", async () => {
  const f = await fixture()
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const attempt = await f.taskAndAttempt()
  await f.fetch(attempt)
  const receipts = deliveryPage(f.repository, f.projectKey)
  const originalTask = f.repository.get(attempt.task_id)
  const at = Date.now() + 5
  f.repository.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_evidence
    (id,plan_id,task_id,attempt_id,kind,artifact,body,created_at)
    VALUES('regression-check',?,?,?,'verification','artifact',?,?)`,
      )
      .run(
        attempt.plan_id,
        attempt.task_id,
        attempt.id,
        JSON.stringify({
          id: "tests",
          command: "bun test",
          exitCode: 1,
          startedAt: at,
          endedAt: at + 1,
          stdout: "Signal owner disposed unexpectedly",
          stderr: "",
          timedOut: false,
          aborted: false,
        }),
        at,
      ),
  )
  const report = {
    projectKey: f.projectKey,
    candidateID: f.candidate.id,
    evidenceID: "regression-check",
    sessionID: "owner",
    reason: "This advice's owner retention caused the linked ownership regression.",
  }
  const pending = await prepareRepairGambits(
    f.repository,
    f.index,
    attempt,
    "Signal owner disposed unexpectedly",
  )
  recordRegression(f.repository, report, at + 2)
  recordRegression(f.repository, report, at + 3)
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("retired")
  expect(evaluationPage(f.repository, f.candidate.id)).toHaveLength(1)
  expect(deliveryPage(f.repository, f.projectKey)).toEqual(receipts)
  expect(pending?.() ?? "").not.toContain("Applicable Gambit")
  expect(f.repository.get(attempt.task_id)).toEqual(originalTask)
  expect(() => recordRegression(f.repository, { ...report, projectKey: "other" }, at)).toThrow(
    "project",
  )
})

test("cycling native outcome joins appends late acceptance/correction facts without replacing the original evaluation", async () => {
  const f = await fixture()
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const attempt = await f.taskAndAttempt()
  await f.fetch(attempt)
  await reconcileEvaluation(f.repository, f.projectKey, 1)
  const initial = evaluationPage(f.repository, f.candidate.id)
  const at = Date.now() + 10
  f.repository.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_evidence
    (id,plan_id,task_id,attempt_id,kind,artifact,body,created_at)
    VALUES('accepted-check',?,?,?,'verification','artifact',?,?)`,
      )
      .run(
        attempt.plan_id,
        attempt.task_id,
        attempt.id,
        JSON.stringify({
          id: "tests",
          command: "bun test",
          exitCode: 0,
          startedAt: at,
          endedAt: at + 1,
          stdout: "",
          stderr: "",
          timedOut: false,
          aborted: false,
        }),
        at,
      ),
  )
  f.runner.move(attempt.plan_id, attempt.task_id, "VERIFY")
  f.runner.move(attempt.plan_id, attempt.task_id, "ACCEPT")
  expect(await reconcileEvaluation(f.repository, f.projectKey, 2)).toBe(true)
  const current = () =>
    f.repository.read(
      (db) =>
        db
          .query<{ fact_json: string }, [string]>(
            `SELECT f.fact_json FROM gambit_observation_current c JOIN gambit_observation_facts f
     ON f.sequence=c.sequence WHERE c.candidate_id=?`,
          )
          .get(f.candidate.id)!.fact_json,
    )
  expect(JSON.parse(current()).outcome).toBe("success")
  f.repository.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_transitions
    (plan_id,task_id,version,event,payload,created_at) VALUES(?,?,1,'RETAINED_REPAIR_REQUESTED','{}',?)`,
      )
      .run(attempt.plan_id, attempt.task_id, at + 2),
  )
  expect(await reconcileEvaluation(f.repository, f.projectKey, 3)).toBe(true)
  expect(JSON.parse(current())).toMatchObject({ outcome: "failure", design: "confounded" })
  expect(evaluationPage(f.repository, f.candidate.id)[0]).toEqual(initial[0]!)
  expect(evaluationPage(f.repository, f.candidate.id)).toHaveLength(3)
})
