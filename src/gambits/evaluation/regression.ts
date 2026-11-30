import type { TaskRepository } from "../../storage.ts"
import { checkSucceeded } from "../../runner/checks.ts"
import type { RunnerCheckReceipt } from "../../runner/artifacts.ts"
import { evaluateIn } from "./records.ts"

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
       WHERE e.id=? AND e.kind='verification' AND c.id=? AND c.project_key=?
       AND e.created_at>=d.created_at AND json_extract(d.receipt_json,'$.arm')!='without'
       LIMIT 1`,
      )
      .get(input.evidenceID, input.candidateID, input.projectKey)
    if (!row) throw new Error("Regression must cite a verification on this project's exposed work")
    const check = JSON.parse(row.body) as RunnerCheckReceipt
    if (
      checkSucceeded(check) ||
      check.aborted ||
      check.timedOut ||
      !Number.isInteger(check.exitCode) ||
      !Number.isFinite(check.startedAt) ||
      check.startedAt < row.exposed_at ||
      !Number.isFinite(check.endedAt) ||
      check.endedAt < check.startedAt ||
      check.phasesComplete === false ||
      check.processCleanup?.state === "uncertain"
    )
      throw new Error(
        "Regression evidence must be a settled failed check, not cancellation or uncertain cleanup",
      )
    if (!input.reason.trim()) throw new Error("Explicit attribution requires a reason")
    db.query(
      `INSERT INTO gambit_regressions(candidate_id,evidence_id,actor,reason,created_at)
      VALUES(?,?,?,?,?) ON CONFLICT(candidate_id,evidence_id) DO NOTHING`,
    ).run(input.candidateID, input.evidenceID, input.sessionID, input.reason, at)
    evaluateIn(db, input.candidateID, "explicit-attributed-regression", at)
  })
}
