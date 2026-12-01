import type { RunnerCheckReceipt } from "../../runner/artifacts.ts"
import { checkSucceeded } from "../../runner/checks.ts"
import { planIs } from "../../runner/identity-read.ts"
import type { TaskRepository } from "../../storage.ts"
import { privacyStats, safeText } from "../../trajectory/privacy.ts"
import type { DeliveryReceipt } from "./contract.ts"
import { targetMatches } from "./selection.ts"

type EvidenceRow = {
  rowid: number
  id: string
  attempt_id: string
  body: string
  artifact: string
  created_at: number
}

function targetFailure(receipt: DeliveryReceipt, check: RunnerCheckReceipt) {
  if (
    check.aborted ||
    check.phasesComplete === false ||
    check.processCleanup?.state === "uncertain" ||
    (receipt.sourceCheck && check.command !== receipt.sourceCheck.command)
  )
    return "unavailable"
  const text = `${check.stdout ?? ""}\n${check.stderr ?? ""}`
  if (!checkSucceeded(check) && targetMatches(receipt.target, text)) return "observed"
  return text.trim() ? "not-observed" : "unavailable"
}

function subsequentChecks(rows: EvidenceRow[], receipt: DeliveryReceipt) {
  return rows.flatMap((row) => {
    const check = JSON.parse(row.body) as RunnerCheckReceipt
    if (!Number.isFinite(check.startedAt) || check.startedAt < receipt.at) return []
    return [
      {
        evidenceID: row.id,
        attemptID: row.attempt_id,
        checkID: check.id,
        artifact: row.artifact,
        at: check.endedAt,
        passed: checkSucceeded(check),
        settled:
          !check.aborted &&
          !check.timedOut &&
          check.phasesComplete !== false &&
          check.processCleanup?.state !== "uncertain" &&
          Number.isInteger(check.exitCode),
        targetFailure: targetFailure(receipt, check),
      },
    ]
  })
}

function exposure(
  receipt: DeliveryReceipt,
  checkpoint: { state: string; message_id: string } | null | undefined,
  prompt: { state: string } | null | undefined,
) {
  if (receipt.arm === "without") return "withheld-optional-candidate"
  if (receipt.trigger === "upfront") return "tool-result-prepared; model consumption unproven"
  if (checkpoint?.state === "admitted" && checkpoint.message_id === receipt.messageID)
    return "checkpoint-admitted; model consumption unproven"
  return prompt?.state === "completed"
    ? "native-prompt-acknowledged; model consumption unproven"
    : "native-prompt-unconfirmed"
}

function evidenceClass(receipt: DeliveryReceipt, otherExposure: number, corrections: number) {
  if (receipt.trigger === "known-failure") return "rescue-observational"
  // Using only actual co-exposures would remove more units from the treatment
  // arm than from control. Match eligibility before comparing assignment arms.
  if (receipt.competingCandidates.length > 1 || otherExposure || corrections) return "confounded"
  return receipt.policy === "selective-randomized-v2" && ["with", "without"].includes(receipt.arm)
    ? "randomized-intention-to-treat"
    : "interleaved-observational"
}

/** Joins durable runner records, never transcripts or a second outcome authority. */
export function deliveryEvidence(repository: TaskRepository, receipt: DeliveryReceipt, after = 0) {
  const rows = repository.read((db) =>
    db
      .query<EvidenceRow, [string, string, number, number, string]>(
        `SELECT e.rowid,e.id,e.attempt_id,e.body,e.artifact,e.created_at FROM runner_evidence e
     JOIN runner_attempts a ON a.id=e.attempt_id
     WHERE e.plan_id=? AND e.task_id=? AND e.created_at>=? AND e.rowid>? AND e.kind='verification'
       AND a.number>=(SELECT number FROM runner_attempts WHERE id=?)
     ORDER BY e.rowid LIMIT 50`,
      )
      .all(receipt.planID, receipt.taskID, receipt.at, after, receipt.attemptID),
  )
  const checks = subsequentChecks(rows, receipt)
  const task = repository.read((db) =>
    db
      .query<{ state: string; artifact: string | null }, [string, string]>(
        "SELECT state,artifact FROM runner_nodes WHERE plan_id=? AND task_id=? LIMIT 1",
      )
      .get(receipt.planID, receipt.taskID),
  )
  const attempt = repository.read((db) =>
    db
      .query<{ state: string; token_count: number | null; tool_count: number }, [string]>(
        "SELECT state,token_count,tool_count FROM runner_attempts WHERE id=? LIMIT 1",
      )
      .get(receipt.attemptID),
  )
  const prompt = repository.read((db) =>
    db
      .query<{ id: string; state: string }, [string, string]>(
        `SELECT id,state FROM runner_effects WHERE attempt_id=? AND kind='prompt'
     AND json_extract(payload,'$.messageID')=? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(receipt.attemptID, receipt.messageID),
  )
  const corrections = repository.read((db) =>
    db
      .query<{ id: number; event: string; created_at: number }, [string, string, number]>(
        `SELECT id,event,created_at FROM runner_transitions WHERE ${planIs(db, "runner_transitions")} AND task_id=? AND created_at>=?
      AND event IN ('REPAIR','RETAINED_REPAIR_REQUESTED','ATTEMPT_RESUMED','RETRY_REQUESTED','TAKEOVER_REQUESTED')
      ORDER BY id LIMIT 50`,
      )
      .all(receipt.planID, receipt.taskID, receipt.at),
  )
  const otherExposure = repository.read(
    (db) =>
      db
        .query<{ present: number }, [string, string, number, string]>(
          `SELECT EXISTS(SELECT 1 FROM gambit_deliveries WHERE project_key=? AND task_id=?
            AND task_revision=? AND (candidate_id<>? OR json_extract(receipt_json,'$.trigger')<>'upfront')
            AND json_extract(receipt_json,'$.arm')!='without') AS present`,
        )
        .get(receipt.projectKey, receipt.taskID, receipt.taskRevision, receipt.candidateID)!
        .present,
  )
  const checkpoint = receipt.checkpointRequestID
    ? repository.read((db) =>
        db
          .query<{ state: string; message_id: string }, [string, string]>(
            `SELECT state,json_extract(payload,'$.messageID') AS message_id FROM recovery_checkpoint_delivery WHERE project_directory=? AND request_id=? LIMIT 1`,
          )
          .get(repository.projectDirectory, receipt.checkpointRequestID!),
      )
    : null
  const stats = privacyStats()
  // Full exact text remains in the authorized original read; display/export follows trajectory redaction.
  const safeReceipt = {
    ...receipt,
    text: safeText(receipt.text, stats),
    target: safeText(receipt.target, stats),
    sourceCheck: receipt.sourceCheck && {
      ...receipt.sourceCheck,
      command: safeText(receipt.sourceCheck.command, stats),
    },
  }
  return {
    receipt: safeReceipt,
    exposure: exposure(receipt, checkpoint, prompt),
    checkpoint: checkpoint ?? null,
    promptEffect: prompt ?? null,
    evidenceClass: evidenceClass(receipt, otherExposure, corrections.length),
    checks,
    nextEvidenceAfter: rows.length === 50 ? rows.at(-1)!.rowid : null,
    corrections,
    correctionsTruncated: corrections.length === 50,
    task: task ?? null,
    attempt: attempt ?? null,
    measurement: {
      deliveryTokens: receipt.tokens,
      preparationMs: receipt.preparationMs,
      preparationBasis:
        "Cumulative lookup wall time; count each preparationID once using its largest preparationMs, not once per candidate.",
      targetMatchBasis:
        "Normalized lexical pitfall/output overlap, not proof of target execution or causation",
      tokenCountBasis: "attempt cumulative snapshot; not an attributed delivery cost",
      effortReference: `trajectory.effort task:${receipt.taskID}`,
      usageReference: `managed-usage session:${receipt.sessionID}`,
      marketCost: null,
      limits:
        "No causal benefit/correction claim. Missing output, usage and price stay unresolved. Passing checks without the target text do not prove its execution. Include failed work, Builder overhead and all interventions in evaluation.",
    },
  }
}
