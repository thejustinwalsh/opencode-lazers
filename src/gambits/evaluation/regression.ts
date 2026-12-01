import type { TaskRepository } from "../../storage.ts"
import { checkSucceeded } from "../../runner/checks.ts"
import type { RunnerCheckReceipt } from "../../runner/artifacts.ts"
import { evaluateIn } from "./records.ts"

function interruptedCheck(check: RunnerCheckReceipt) {
  return (
    check.aborted ||
    check.timedOut ||
    check.phasesComplete === false ||
    check.processCleanup?.state === "uncertain"
  )
}

function checkAfterExposure(check: RunnerCheckReceipt, exposedAt: number) {
  return (
    Number.isFinite(check.startedAt) &&
    check.startedAt >= exposedAt &&
    Number.isFinite(check.endedAt) &&
    check.endedAt >= check.startedAt
  )
}

function assertSettledFailure(check: RunnerCheckReceipt, exposedAt: number) {
  if (
    checkSucceeded(check) ||
    interruptedCheck(check) ||
    !Number.isInteger(check.exitCode) ||
    !checkAfterExposure(check, exposedAt)
  )
    throw new Error(
      "Regression evidence must be a settled failed check, not cancellation or uncertain cleanup",
    )
}

/** An explicit attributed regression is not inferred from text overlap or Builder
 * judgement. The authorized Architect must cite an actual settled failed check
 * on work exposed to this revision. Repeated reports are idempotent.
 */
export function recordRegression(
  repository: TaskRepository,
  input: {
    projectKey: string
    candidateID: string
    evidenceID: string
    sessionID: string
    reason: string
  },
  at: number,
) {
  repository.atomic((db) => {
    // Delivery plan identity lives in the immutable receipt, not a duplicated
    // column. Require same plan/task, and evidence after the actual exposure.
    const row = db
      .query<{ body: string; exposed_at: number }, [string, string, string]>(
        `SELECT e.body,d.created_at AS exposed_at FROM runner_evidence e JOIN gambit_deliveries d
       ON d.task_id=e.task_id AND json_extract(d.receipt_json,'$.planID')=e.plan_id
       JOIN gambit_candidates c ON c.id=d.candidate_id
       JOIN runner_attempts exposed ON exposed.id=d.attempt_id
       JOIN runner_attempts checked ON checked.id=e.attempt_id
         AND checked.plan_id=exposed.plan_id AND checked.task_id=exposed.task_id
         AND checked.number>=exposed.number
       WHERE e.id=? AND e.kind='verification' AND c.id=? AND c.project_key=?
       AND e.created_at>=d.created_at AND json_extract(d.receipt_json,'$.arm')!='without'
       LIMIT 1`,
      )
      .get(input.evidenceID, input.candidateID, input.projectKey)
    if (!row) throw new Error("Regression must cite a verification on this project's exposed work")
    const check = JSON.parse(row.body) as RunnerCheckReceipt
    assertSettledFailure(check, row.exposed_at)
    if (!input.reason.trim()) throw new Error("Explicit attribution requires a reason")
    db.query(
      `INSERT INTO gambit_regressions(candidate_id,evidence_id,actor,reason,created_at)
      VALUES(?,?,?,?,?) ON CONFLICT(candidate_id,evidence_id) DO NOTHING`,
    ).run(input.candidateID, input.evidenceID, input.sessionID, input.reason, at)
    evaluateIn(db, input.candidateID, "explicit-attributed-regression", at)
  })
}
