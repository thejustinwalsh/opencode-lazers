import { fingerprint } from "../../identity.ts"
import { aliasesFor } from "../../project-key.ts"
import type { RunnerCheckReceipt } from "../artifacts.ts"
import { PlanInput } from "../schema.ts"
import type { AdoptionRow, AttemptRow, PlanRow, RunnerStore } from "../store.ts"
import { currentAdoptionInputFingerprint } from "../adoption-preparation.ts"
import type { IntegrationTaskSource } from "./task-sources.ts"
import { verifiedAdoptionChecks } from "./adoption-check-evidence.ts"

export type AdoptionIntegrationQualification = {
  adoptionID: string
  inputFingerprint: string
  planRevision: number
  taskRevision: number
  originalAttemptID: string
  originalAttemptState: string
  originalArtifact: string
  descendantCommit: string
  combinedArtifact: string
  taskCheckFingerprint: string
  combinedCheckFingerprint: string
}

type AdoptionEvent = {
  adoptionID?: unknown
  attemptID?: unknown
  oldArtifact?: unknown
  descendantCommit?: unknown
  targetBranch?: unknown
  landingHead?: unknown
  reason?: unknown
  taskChecks?: unknown
  combinedChecks?: unknown
}

function invalidAdoption(taskID: string): never {
  throw new Error(
    `Accepted task ${taskID} has no current accepted descendant adoption qualification`,
  )
}

function latestAdoption(
  store: RunnerStore,
  source: IntegrationTaskSource,
): AdoptionRow | undefined {
  const latest = store.repository.read((db) =>
    db
      .query<{ id: string }, [string, string, string]>(
        `SELECT a.id FROM runner_adoptions a JOIN runner_plans p ON p.id=a.plan_id
         WHERE p.project_directory=? AND a.plan_id=? AND a.task_id=?
         ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1`,
      )
      .get(store.repository.projectDirectory, source.node.plan_id, source.node.task_id),
  )
  return latest ? store.adoption(latest.id) : undefined
}

function validAttempt(
  store: RunnerStore,
  source: IntegrationTaskSource,
  adoption: AdoptionRow,
): AttemptRow | undefined {
  if (
    source.attempts.length ||
    store.latestAttemptID(adoption.plan_id, adoption.task_id) !== adoption.attempt_id
  )
    return undefined
  const attempt = store.attempt(adoption.attempt_id)
  return attemptMatchesAdoption(attempt, adoption) ? attempt : undefined
}

function attemptMatchesAdoption(
  attempt: AttemptRow | undefined,
  adoption: AdoptionRow,
): attempt is AttemptRow {
  return Boolean(
    attempt &&
    attempt.plan_id === adoption.plan_id &&
    attempt.task_id === adoption.task_id &&
    attempt.id === adoption.attempt_id &&
    attempt.state === adoption.attempt_state &&
    attempt.artifact === adoption.old_artifact &&
    validOriginalAttemptState(adoption),
  )
}

function validOriginalAttemptState(adoption: AdoptionRow): boolean {
  if (adoption.node_state === "accepted" && adoption.attempt_state === "accepted") return true
  return ["ready", "failed"].includes(adoption.node_state) && adoption.attempt_state === "failed"
}

function matchingAdoption(
  store: RunnerStore,
  source: IntegrationTaskSource,
  selectedAttemptID?: string,
  newerQualificationAt?: number,
): AdoptionRow | undefined {
  const { node } = source
  const adoption = latestAdoption(store, source)
  if (!candidateAdoptionMatches(store, node, adoption)) return undefined
  if (!newerThanRetained(adoption, newerQualificationAt)) return undefined
  if (!adoptionStateAccepted(adoption)) return invalidAdoption(node.task_id)
  if (selectedAttemptID || node.state !== "accepted") return invalidAdoption(node.task_id)
  if (!adoptionBindsTask(adoption, node)) return invalidAdoption(node.task_id)
  if (adoption.descendant_commit === adoption.old_artifact) return invalidAdoption(node.task_id)
  return adoption
}

function candidateAdoptionMatches(
  store: RunnerStore,
  node: IntegrationTaskSource["node"],
  adoption: AdoptionRow | undefined,
): adoption is AdoptionRow {
  if (!adoption || !node.artifact) return false
  return store.sameArtifact(adoption.descendant_commit, node.artifact)
}

function newerThanRetained(adoption: AdoptionRow, retainedCreatedAt: number | undefined): boolean {
  return retainedCreatedAt === undefined || adoption.created_at > retainedCreatedAt
}

function adoptionStateAccepted(adoption: AdoptionRow): boolean {
  return adoption.state === "accepted" && adoption.hold_reason === null
}

function adoptionBindsTask(adoption: AdoptionRow, node: IntegrationTaskSource["node"]): boolean {
  return (
    Boolean(adoption.id) && adoption.plan_id === node.plan_id && adoption.task_id === node.task_id
  )
}

function acceptedAdoptionPlan(store: RunnerStore, adoption: AdoptionRow, taskID: string) {
  const plan = store.plan(adoption.plan_id)
  if (!plan) return invalidAdoption(taskID)
  if (!["accepted", "cleanup-blocked"].includes(plan.state)) return invalidAdoption(taskID)
  if (!plan.artifact || !store.sameArtifact(plan.artifact, adoption.combined_artifact))
    return invalidAdoption(taskID)
  return plan
}

function acceptedAdoptionTask(store: RunnerStore, adoption: AdoptionRow, taskID: string) {
  const task = store.repository.get(adoption.task_id)
  if (!task) return invalidAdoption(taskID)
  if (task.revision !== adoption.task_revision) return invalidAdoption(taskID)
  if (task.provenance.projectDirectory !== store.repository.projectDirectory)
    return invalidAdoption(taskID)
  return task
}

function acceptedAdoptionContext(
  store: RunnerStore,
  source: IntegrationTaskSource,
  adoption: AdoptionRow,
) {
  const { node } = source
  const plan = acceptedAdoptionPlan(store, adoption, node.task_id)
  const task = acceptedAdoptionTask(store, adoption, node.task_id)
  const attempt = validAttempt(store, source, adoption)
  if (!attempt) return invalidAdoption(node.task_id)

  const input = PlanInput.parse(JSON.parse(plan.body))
  if (
    input.nodes.find((item) => item.taskID === task.id)?.revision !== task.revision ||
    !/^(?:v2:)?[a-f0-9]{64}$/.test(adoption.input_fingerprint)
  )
    return invalidAdoption(node.task_id)
  return { plan, task, attempt, input }
}

function adoptionFingerprintCurrent(
  store: RunnerStore,
  projectID: string | undefined,
  adoption: AdoptionRow,
  plan: PlanRow,
): boolean {
  if (!projectID) return false
  try {
    const matches = (id: string) =>
      currentAdoptionInputFingerprint(store, id, plan, adoption) === adoption.input_fingerprint
    // Adopted evidence keeps the OpenCode project ID it was originally written with.
    return matches(projectID) || aliasesFor(store.repository, projectID).some(matches)
  } catch {
    return false
  }
}

function acceptedAdoptionEvent(
  store: RunnerStore,
  adoption: AdoptionRow,
  attempt: AttemptRow,
): AdoptionEvent | undefined {
  const event = store.latestTransition<AdoptionEvent>(
    adoption.plan_id,
    adoption.task_id,
    "DESCENDANT_ADOPTED",
  )
  if (
    !event ||
    event.adoptionID !== adoption.id ||
    event.attemptID !== attempt.id ||
    event.oldArtifact !== adoption.old_artifact ||
    event.descendantCommit !== adoption.descendant_commit ||
    event.targetBranch !== adoption.target_branch ||
    event.landingHead !== adoption.landing_head ||
    event.reason !== adoption.reason
  )
    return undefined
  return event
}

function adoptionCheckQualification(
  store: RunnerStore,
  adoption: AdoptionRow,
  planInput: PlanInput,
  taskVerification: readonly { id: string; command: string }[],
  event: AdoptionEvent,
): { taskChecks: RunnerCheckReceipt[]; combinedChecks: RunnerCheckReceipt[] } | undefined {
  const taskChecks = verifiedAdoptionChecks(
    store,
    adoption,
    "task",
    taskVerification,
    adoption.descendant_commit,
    adoption.task_workspace,
    event.taskChecks,
  )
  const combinedChecks = verifiedAdoptionChecks(
    store,
    adoption,
    "combined",
    planInput.verification,
    adoption.combined_artifact,
    adoption.combined_workspace,
    event.combinedChecks,
  )
  return taskChecks && combinedChecks ? { taskChecks, combinedChecks } : undefined
}

function planAcceptanceMatches(store: RunnerStore, adoption: AdoptionRow): boolean {
  const planAcceptance = store.latestTransition<{
    adoptionID?: unknown
    artifact?: unknown
    taskArtifact?: unknown
  }>(adoption.plan_id, null, "PLAN_ACCEPTED")
  if (
    planAcceptance?.adoptionID !== adoption.id ||
    typeof planAcceptance.artifact !== "string" ||
    !store.sameArtifact(planAcceptance.artifact, adoption.combined_artifact) ||
    planAcceptance.taskArtifact !== adoption.descendant_commit
  )
    return false
  return true
}

/**
 * Resolve the latest accepted adoption only when its durable check receipts and acceptance event
 * still agree with the current task, plan, node and original worker attempt.
 */
export function adoptedIntegrationSource(
  store: RunnerStore,
  source: IntegrationTaskSource,
  selectedAttemptID?: string,
  projectID?: string,
  newerQualificationAt?: number,
):
  | {
      artifact: string
      attemptID: null
      baseCommit: string
      workspace: string
      adoptionQualification: AdoptionIntegrationQualification
    }
  | undefined {
  const { node } = source
  const adoption = matchingAdoption(store, source, selectedAttemptID, newerQualificationAt)
  if (!adoption) return undefined

  const context = acceptedAdoptionContext(store, source, adoption)
  if (!adoptionFingerprintCurrent(store, projectID, adoption, context.plan))
    return invalidAdoption(node.task_id)
  const event = acceptedAdoptionEvent(store, adoption, context.attempt)
  if (!event) return invalidAdoption(node.task_id)

  const checks = adoptionCheckQualification(
    store,
    adoption,
    context.input,
    context.task.proposal.verification,
    event,
  )
  if (!checks || !planAcceptanceMatches(store, adoption)) return invalidAdoption(node.task_id)

  return {
    artifact: node.artifact!,
    attemptID: null,
    baseCommit: context.attempt.base_commit,
    workspace: context.attempt.workspace,
    adoptionQualification: {
      adoptionID: adoption.id,
      inputFingerprint: adoption.input_fingerprint,
      planRevision: context.plan.revision,
      taskRevision: context.task.revision,
      originalAttemptID: context.attempt.id,
      originalAttemptState: context.attempt.state,
      originalArtifact: context.attempt.artifact!,
      descendantCommit: adoption.descendant_commit,
      combinedArtifact: adoption.combined_artifact,
      taskCheckFingerprint: fingerprint(checks.taskChecks),
      combinedCheckFingerprint: fingerprint(checks.combinedChecks),
    },
  }
}
