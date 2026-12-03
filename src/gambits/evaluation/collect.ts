import { plannedWorkerAgent } from "../../runner/worker-agent.ts"
import { fingerprint } from "../../identity.ts"
import type { Database } from "bun:sqlite"
import type { TaskRepository } from "../../storage.ts"
import { deliveryEvidence } from "../delivery/evidence.ts"
import { deliveryPage } from "../delivery/records.ts"
import type { DeliveryReceipt } from "../delivery/contract.ts"
import type { Observation } from "./contract.ts"
import { evaluateIn, observeIn } from "./records.ts"
import type { ManagedUsageIndexReader } from "../../models/managed-usage-valuation.ts"
import { refreshWorkSources } from "./accounting-sources.ts"
import { refreshWorkerReportSources } from "./accounting-reports.ts"
import { builderOverheadCurrent, reconcileBuilderOverhead } from "./accounting-sweep.ts"
import { accountingBasis, collectedEconomics } from "./accounting.ts"
import { ensureTranscriptMetaSchema } from "../../transcript-meta/schema.ts"
import { PlanInput } from "../../runner/schema.ts"
import { refreshTaskChecksAndReviews } from "./unattributed-work.ts"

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
  if (!task) return null
  return {
    objective: task.proposal.objective,
    acceptance: task.proposal.acceptance,
    verification: task.proposal.verification,
    constraints: task.proposal.constraints,
    assumptions: task.proposal.assumptions,
    exclusions: task.proposal.exclusions,
    writeScope: task.proposal.writeScope,
    createScope: task.proposal.createScope ?? [],
    protectedScope: task.proposal.protectedScope ?? [],
    persona: task.proposal.persona ?? null,
  }
}

function planContract(repository: TaskRepository, receipt: DeliveryReceipt) {
  const row = repository.read((db) =>
    db
      .query<{ base: string | null; body: string; reused: number }, [string]>(
        `SELECT a.base_commit AS base,p.body,EXISTS(
          SELECT 1 FROM runner_attempts b WHERE b.task_id=a.task_id AND b.plan_id<>a.plan_id
        ) AS reused FROM runner_attempts a JOIN runner_plans p ON p.id=a.plan_id WHERE a.id=?`,
      )
      .get(receipt.attemptID),
  )
  const plan = row && PlanInput.safeParse(JSON.parse(row.body)).data
  if (!row?.base || !plan || row.reused || plan.nodes.length !== 1) return null
  return {
    base: row.base,
    workspaceMode: plan.workspaceMode,
    acceptance: plan.acceptance,
    verification: plan.verification,
    agent: plannedWorkerAgent(plan, plan.nodes[0]!),
    persona: plan.nodes.find((node) => node.taskID === receipt.taskID)?.persona ?? null,
  }
}

function observationContext(receipt: DeliveryReceipt, contracts: unknown) {
  return fingerprint({
    project: receipt.projectKey,
    candidate: receipt.candidateID,
    // The worktree path proves attribution, but an isolated task gets a new
    // path by construction. Compare its starting/source identity, not its name.
    applicability: receipt.applicability,
    route: receipt.route,
    trigger: receipt.trigger,
    sourceRevision: receipt.sourceRevision,
    sourceHash: receipt.sourceHash,
    inventory: receipt.evaluationInventory ?? null,
    contracts,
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
  if (receipt.arm === "active") return "active-use"
  if (!contextKnown || evidence.evidenceClass === "confounded") return "confounded"
  return randomizedAssignment(receipt, evidence) ? "randomized-v2" : "observational"
}

function observationFor(
  repository: TaskRepository,
  receipt: DeliveryReceipt,
  shared: ReturnType<typeof accountingBasis>,
): Observation {
  const evidence = deliveryEvidence(repository, receipt)
  const task = taskContract(repository.get(receipt.taskID))
  const plan = planContract(repository, receipt)
  const context = observationContext(receipt, { task, plan })
  const design = observationDesign(
    receipt,
    evidence,
    Boolean(plan && receipt.sourceRevision && receipt.evaluationInventory && task),
  )
  const outcome = outcomeOf(evidence)
  const economics = repository.read((db) =>
    collectedEconomics(db, receipt, outcome, repository.projectDirectory, shared),
  )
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

function firstAssignment(db: Database, receipt: DeliveryReceipt) {
  return (
    db
      .query<{ id: string }, [string, string, number]>(
        `SELECT id FROM gambit_deliveries WHERE candidate_id=? AND task_id=?
     AND task_revision=? ORDER BY sequence LIMIT 1`,
      )
      .get(receipt.candidateID, receipt.taskID, receipt.taskRevision)?.id === receipt.id
  )
}

function applyObservations(
  db: Database,
  repository: TaskRepository,
  projectKey: string,
  page: ReturnType<typeof deliveryPage>,
  at: number,
) {
  const shared = accountingBasis(db, projectKey)
  const touched = new Map<string, Set<string>>()
  for (const { receipt } of page) {
    // A later rescue must not replace the original randomized assignment.
    if (!firstAssignment(db, receipt)) continue
    const fact = observationFor(repository, receipt, shared)
    const observation = observeIn(db, fact, at)
    if (!observation) continue
    const contexts = touched.get(fact.candidateID) ?? new Set<string>()
    touched.set(fact.candidateID, contexts)
    contexts.add(fact.context)
    if (observation.previousContext) contexts.add(observation.previousContext)
  }
  for (const [candidate, contexts] of touched)
    for (const context of contexts) evaluateIn(db, candidate, context, at)
  return touched.size > 0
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
  const budget = 20
  const rows = deliveryPage(repository, projectKey, { after, limit: budget + 1 })
  const page = rows.slice(0, budget)
  // Native measurement and Models valuation may await; never hold the evaluation
  // write transaction across host/price reads. The existing tick owns this work.
  if (page.length) {
    if (!(await reconcileBuilderOverhead(repository, projectKey, readIndex, signal, at)))
      return false
    for (const taskID of new Set(page.map(({ receipt }) => receipt.taskID))) {
      await refreshWorkSources(repository, projectKey, taskID, readIndex, signal, at)
      const reviews = await refreshTaskChecksAndReviews(
        repository,
        taskID,
        projectKey,
        readIndex,
        signal,
        at,
      )
      await refreshWorkerReportSources(
        repository,
        projectKey,
        taskID,
        readIndex,
        signal,
        at,
        reviews,
      )
    }
  }
  return repository.atomic((db) => {
    if (page.length && !builderOverheadCurrent(db, projectKey)) return false
    if (!page.length) {
      if (after)
        db.query("UPDATE gambit_evaluation_cursor SET delivery_after=0 WHERE project_key=?").run(
          projectKey,
        )
      return false
    }
    const changed = applyObservations(db, repository, projectKey, page, at)
    db.query(
      `INSERT INTO gambit_evaluation_cursor(project_key,delivery_after) VALUES(?,?)
      ON CONFLICT(project_key) DO UPDATE SET delivery_after=excluded.delivery_after
      WHERE gambit_evaluation_cursor.delivery_after IS NOT excluded.delivery_after`,
    ).run(projectKey, rows.length > budget ? page.at(-1)!.sequence : 0)
    return changed
  })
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
