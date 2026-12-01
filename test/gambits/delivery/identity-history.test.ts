import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { RetentionService } from "../../../src/retention/service.ts"
import { asLegacyHistory } from "../../../src/runner/identity.fixture.ts"
import { forgetKeysReady } from "../../../src/runner/identity-read.ts"
import { deliveryEvidence } from "../../../src/gambits/delivery/evidence.ts"
import { deliveryPage } from "../../../src/gambits/delivery/records.ts"
import { fixture } from "./fixture.ts"

function captureQueries<T>(work: () => T) {
  const queries: string[] = []
  const original = Database.prototype.query
  Database.prototype.query = function (this: Database, sql: string) {
    queries.push(sql)
    return original.call(this, sql)
  } as typeof original
  try {
    return { result: work(), queries }
  } finally {
    Database.prototype.query = original
  }
}

function transition(
  db: Database,
  planID: string,
  taskID: string,
  event: string,
  createdAt: number,
) {
  db.query(
    "INSERT INTO runner_transitions(plan_id,task_id,version,event,payload,created_at) VALUES(?,?,1,?,'{}',?)",
  ).run(planID, taskID, event, createdAt)
}

test("delivery evidence correction and check pages retain their filters with integer plan keys", async () => {
  const f = await fixture()
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const attempt = await f.taskAndAttempt("identity-history")
  await f.fetch(attempt)
  const receipt = deliveryPage(f.repository, f.projectKey)[0]!.receipt
  const foreign = await f.taskAndAttempt("identity-history-foreign")

  const expectedCorrectionIDs: number[] = []
  f.repository.atomic((db) => {
    transition(db, attempt.plan_id, attempt.task_id, "REPAIR", receipt.at - 1)
    // Seed excluded rows before the page fills so the limit cannot hide a missing filter.
    transition(db, attempt.plan_id, "foreign-task", "REPAIR", receipt.at)
    transition(db, foreign.plan_id, attempt.task_id, "REPAIR", receipt.at)
    transition(db, attempt.plan_id, attempt.task_id, "UNRELATED", receipt.at)
    for (let index = 0; index < 52; index++) {
      const row = db
        .query<{ id: number }, [string, string, string, number]>(
          "INSERT INTO runner_transitions(plan_id,task_id,version,event,payload,created_at) VALUES(?,?,1,?,'{}',?) RETURNING id",
        )
        .get(
          attempt.plan_id,
          attempt.task_id,
          index % 2 ? "RETRY_REQUESTED" : "REPAIR",
          receipt.at + index,
        )!
      expectedCorrectionIDs.push(row.id)
    }

    const addEvidence = (
      id: string,
      planID: string,
      taskID: string,
      kind: string,
      createdAt: number,
      startedAt: number,
    ) =>
      db
        .query(
          "INSERT INTO runner_evidence(id,plan_id,task_id,attempt_id,kind,artifact,body,created_at) VALUES(?,?,?,?,?,'artifact',?,?)",
        )
        .run(
          id,
          planID,
          taskID,
          attempt.id,
          kind,
          JSON.stringify({
            id,
            command: "bun test",
            exitCode: 0,
            startedAt,
            endedAt: startedAt + 1,
            stdout: "ok",
            stderr: "",
            timedOut: false,
            aborted: false,
          }),
          createdAt,
        )

    addEvidence(
      "wrong-time",
      attempt.plan_id,
      attempt.task_id,
      "verification",
      receipt.at - 1,
      receipt.at,
    )
    addEvidence(
      "wrong-task",
      attempt.plan_id,
      "foreign-task",
      "verification",
      receipt.at,
      receipt.at,
    )
    addEvidence(
      "wrong-plan",
      foreign.plan_id,
      attempt.task_id,
      "verification",
      receipt.at,
      receipt.at,
    )
    addEvidence("wrong-kind", attempt.plan_id, attempt.task_id, "failure", receipt.at, receipt.at)
    addEvidence(
      "started-before-receipt",
      attempt.plan_id,
      attempt.task_id,
      "verification",
      receipt.at,
      receipt.at - 1,
    )
    for (let index = 0; index < 52; index++)
      addEvidence(
        `check-${index}`,
        attempt.plan_id,
        attempt.task_id,
        "verification",
        receipt.at + index + 1,
        receipt.at + index + 1,
      )
  })

  const read = (after = 0) => captureQueries(() => deliveryEvidence(f.repository, receipt, after))
  asLegacyHistory(f.repository)
  const legacy = read()
  const correctionQuery = legacy.queries.find((sql) =>
    sql.startsWith("SELECT id,event,created_at FROM runner_transitions"),
  )!
  expect(correctionQuery).toContain("WHERE plan_id=? AND task_id=? AND created_at>=?")
  expect(correctionQuery).toContain("ORDER BY id LIMIT 50")
  expect(legacy.result.corrections.map(({ id }) => id)).toEqual(expectedCorrectionIDs.slice(0, 50))
  expect(legacy.result.correctionsTruncated).toBe(true)
  expect(legacy.result.checks.map(({ evidenceID }) => evidenceID)).toEqual(
    Array.from({ length: 49 }, (_, index) => `check-${index}`),
  )
  expect(legacy.result.nextEvidenceAfter).not.toBeNull()
  const nextPage = read(legacy.result.nextEvidenceAfter!)
  expect(nextPage.result.checks.map(({ evidenceID }) => evidenceID)).toEqual([
    "check-49",
    "check-50",
    "check-51",
  ])
  expect(nextPage.result.nextEvidenceAfter).toBeNull()

  await new RetentionService({ repository: f.repository, host: {} as never }).backfillKeys(30_000)
  forgetKeysReady(f.repository.read((db) => db))
  const keyed = read()
  const keyedCorrectionQuery = keyed.queries.find((sql) =>
    sql.startsWith("SELECT id,event,created_at FROM runner_transitions"),
  )!
  expect(keyedCorrectionQuery).toContain("plan_n=(SELECT n FROM lazers_plan_keys WHERE plan_id=?)")
  expect(keyedCorrectionQuery).toContain("AND task_id=? AND created_at>=?")
  expect(keyedCorrectionQuery).toContain("ORDER BY id LIMIT 50")
  expect(keyed.result).toEqual(legacy.result)
  expect(read(legacy.result.nextEvidenceAfter!).result).toEqual(nextPage.result)
})
