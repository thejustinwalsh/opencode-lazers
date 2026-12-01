import { fingerprint } from "../../identity.ts"
import type { TaskRepository } from "../../storage.ts"
import { deliveryEvidence } from "../delivery/evidence.ts"
import { deliveryPage } from "../delivery/records.ts"
import type { DeliveryReceipt } from "../delivery/contract.ts"
import type { Observation } from "./contract.ts"
import { evaluateIn, observeIn } from "./records.ts"
import type { ManagedUsageIndexReader } from "../../models/managed-usage-valuation.ts"
import { refreshBuilderSources, refreshWorkSources } from "./accounting-sources.ts"
import { refreshBuilderReportSources, refreshWorkerReportSources } from "./accounting-reports.ts"
import { collectedEconomics } from "./accounting.ts"
import { ensureTranscriptMetaSchema } from "../../transcript-meta/schema.ts"

type Evidence = ReturnType<typeof deliveryEvidence>

function settledChecks(evidence: Evidence) {
  return (
    evidence.checks.length > 0 &&
    evidence.nextEvidenceAfter === null &&
    evidence.checks.every((check) => check.settled)
  )
}

function acceptedWork(evidence: Evidence) {
  return (
    ["accepted", "incorporated"].includes(evidence.task!.state) &&
    !evidence.corrections.length &&
    evidence.checks.every((check) => check.passed)
  )
}

function outcomeOf(evidence: Evidence): Observation["outcome"] {
  if (!evidence.task || !evidence.attempt) return "pending"
  if (evidence.task.state === "cancelled") return "censored"
  if (!["accepted", "incorporated", "failed", "exhausted"].includes(evidence.task.state))
    return "pending"
  // Missing, truncated or unsettled checks cannot establish correctness.
  if (!settledChecks(evidence)) return "censored"
  return acceptedWork(evidence) ? "success" : "failure"
}

function taskContract(task: ReturnType<TaskRepository["get"]>) {
  if (!task) return { acceptance: null, verification: null, constraints: null }
  return {
    acceptance: task.proposal.acceptance,
    verification: task.proposal.verification,
    constraints: task.proposal.constraints,
  }
}

function observationContext(
  receipt: DeliveryReceipt,
  base: string | null | undefined,
  task: ReturnType<TaskRepository["get"]>,
) {
  return fingerprint({
    project: receipt.projectKey,
    candidate: receipt.candidateID,
    workspace: receipt.workspace,
    applicability: receipt.applicability,
    route: receipt.route,
    trigger: receipt.trigger,
    base: base ?? null,
    sourceRevision: receipt.sourceRevision,
    sourceHash: receipt.sourceHash,
    ...taskContract(task),
  })
}

function randomizedAssignment(receipt: DeliveryReceipt, evidence: Evidence) {
  return (
    evidence.evidenceClass === "randomized-intention-to-treat" &&
    receipt.probability === 0.5 &&
    receipt.assignmentRate === 0.5
  )
}

function observationDesign(
  receipt: DeliveryReceipt,
  evidence: Evidence,
  contextKnown: boolean,
): Observation["design"] {
  if (receipt.trigger !== "upfront") return "rescue"
  if (!contextKnown || evidence.evidenceClass === "confounded") return "confounded"
  return randomizedAssignment(receipt, evidence) ? "randomized-v2" : "observational"
}

function observationFor(repository: TaskRepository, receipt: DeliveryReceipt): Observation {
  const evidence = deliveryEvidence(repository, receipt)
  const task = repository.get(receipt.taskID)
  const base = repository.read(
    (db) =>
      db
        .query<{ base_commit: string | null }, [string]>(
          "SELECT base_commit FROM runner_attempts WHERE id=?",
        )
        .get(receipt.attemptID)?.base_commit,
  )
  const context = observationContext(receipt, base, task)
  const design = observationDesign(
    receipt,
    evidence,
    Boolean(base && receipt.sourceRevision && task),
  )
  const outcome = outcomeOf(evidence)
  const economics = repository.read((db) => collectedEconomics(db, receipt, outcome))
  const nativeFacts = {
    candidateID: receipt.candidateID,
    // One task/revision is the experimental unit, never one repair/check/attempt.
    unitID: `${receipt.taskID}:${receipt.taskRevision}`,
    context,
    arm: receipt.arm === "without" ? ("without" as const) : ("with" as const),
    design,
    outcome,
    // Lexical non-observation is not proof that a pitfall executed without recurrence.
    recurrence: evidence.checks.some((check) => check.targetFailure === "observed") ? true : null,
  }
  const facts = {
    ...nativeFacts,
    // Maintenance must not treat its own newly allocated fee as new research
    // evidence. Ordinary delivery/outcome corrections still change this identity.
    reviewSource: fingerprint(
      JSON.parse(
        JSON.stringify({
          nativeFacts,
          evidence,
          workSource: economics.accounting.workSourceKey,
        }),
      ),
    ),
    ...economics,
  }
  return { ...facts, source: fingerprint(JSON.parse(JSON.stringify({ facts, evidence }))) }
}

/** One bounded reconciliation slice per existing service tick. Cycling re-reads late
 * corrections, including those on previously accepted tasks; no second outcome owner.
 */
export async function reconcileEvaluation(
  repository: TaskRepository,
  projectKey: string,
  at: number,
  readIndex: ManagedUsageIndexReader = async () => ({
    index: {
      indexID: "unavailable-internal-index",
      retrievedAt: "1970-01-01T00:00:00.000Z",
      pins: [],
    },
    freshness: "unknown",
  }),
  signal: AbortSignal = new AbortController().signal,
) {
  ensureTranscriptMetaSchema(repository)
  const after = repository.read(
    (db) =>
      db
        .query<{ delivery_after: number }, [string]>(
          "SELECT delivery_after FROM gambit_evaluation_cursor WHERE project_key=?",
        )
        .get(projectKey)?.delivery_after ?? 0,
  )
  const page = deliveryPage(repository, projectKey, { after })
  // Native measurement and Models valuation may await; never hold the evaluation
  // write transaction across host/price reads. The existing tick owns this work.
  if (page.length) {
    await refreshBuilderSources(repository, projectKey, readIndex, signal, at)
    await refreshBuilderReportSources(repository, projectKey, readIndex, signal, at)
    for (const taskID of new Set(page.map(({ receipt }) => receipt.taskID))) {
      await refreshWorkSources(repository, projectKey, taskID, readIndex, signal, at)
      await refreshWorkerReportSources(repository, projectKey, taskID, readIndex, signal, at)
    }
  }
  let changed = false
  repository.atomic((db) => {
    const touched = new Map<string, Set<string>>()
    for (const { receipt } of page) {
      const fact = observationFor(repository, receipt)
      // A later rescue must not replace the original randomized assignment.
      const first = db
        .query<{ id: string }, [string, string, number]>(
          `SELECT id FROM gambit_deliveries WHERE candidate_id=? AND task_id=?
         AND task_revision=? ORDER BY sequence LIMIT 1`,
        )
        .get(receipt.candidateID, receipt.taskID, receipt.taskRevision)
      if (first?.id !== receipt.id) continue
      if (!observeIn(db, fact, at)) continue
      changed = true
      let contexts = touched.get(fact.candidateID)
      if (!contexts) touched.set(fact.candidateID, (contexts = new Set()))
      contexts.add(fact.context)
    }
    for (const [candidate, contexts] of touched)
      for (const context of contexts) evaluateIn(db, candidate, context, at)
    db.query(
      `INSERT INTO gambit_evaluation_cursor(project_key,delivery_after) VALUES(?,?)
      ON CONFLICT(project_key) DO UPDATE SET delivery_after=excluded.delivery_after
      WHERE gambit_evaluation_cursor.delivery_after IS NOT excluded.delivery_after`,
    ).run(projectKey, page.length === 100 ? page.at(-1)!.sequence : 0)
  })
  return changed
}

/** Durable changed-data identity, including late corrections but excluding review
 * receipts themselves: an unchanged unsuccessful rewrite cannot trigger itself.
 */
export function reviewDataKey(
  repository: TaskRepository,
  projectKey: string,
  inventoryHash: string,
) {
  return repository.read((db) => {
    const watermark = db
      .query<{ sequence: number }, [string]>(
        `SELECT COALESCE(MAX(f.sequence),0) AS sequence FROM gambit_observation_review_current f
       JOIN gambit_candidates c ON c.id=f.candidate_id WHERE c.project_key=?`,
      )
      .get(projectKey)!.sequence
    const regression = db
      .query<{ count: number }, [string]>(
        `SELECT COUNT(*) AS count FROM gambit_regressions r
       JOIN gambit_candidates c ON c.id=r.candidate_id WHERE c.project_key=?`,
      )
      .get(projectKey)!.count
    const retired = db
      .query<{ count: number }, [string]>(
        "SELECT COUNT(*) AS count FROM gambit_candidates WHERE project_key=? AND state='retired'",
      )
      .get(projectKey)!.count
    return fingerprint({ inventoryHash, watermark, regression, retired })
  })
}
