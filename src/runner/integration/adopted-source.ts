import { fingerprint } from "../../identity.ts"
import { PlanInput } from "../schema.ts"
import type { AdoptionRow, AttemptRow, RunnerStore } from "../store.ts"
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
  return store.repository.read(
    (db) =>
      db
        .query<AdoptionRow, [string, string, string]>(
          `SELECT a.* FROM runner_adoptions a JOIN runner_plans p ON p.id=a.plan_id
         WHERE p.project_directory=? AND a.plan_id=? AND a.task_id=?
         ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1`,
        )
        .get(store.repository.projectDirectory, source.node.plan_id, source.node.task_id) ??
      undefined,
  )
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
  if (
    !attempt ||
    attempt.plan_id !== adoption.plan_id ||
    attempt.task_id !== adoption.task_id ||
    attempt.id !== adoption.attempt_id ||
    attempt.state !== adoption.attempt_state ||
    attempt.artifact !== adoption.old_artifact
  )
    return undefined
  const acceptedOriginal =
    adoption.node_state === "accepted" && adoption.attempt_state === "accepted"
  const failedOriginal =
    ["ready", "failed"].includes(adoption.node_state) && adoption.attempt_state === "failed"
  return acceptedOriginal || failedOriginal ? attempt : undefined
}

/**
 * Resolve the latest accepted adoption only when its durable check receipts and acceptance event
 * still agree with the current task, plan, node and original worker attempt.
 */
export function adoptedIntegrationSource(
  store: RunnerStore,
  source: IntegrationTaskSource,
  selectedAttemptID?: string,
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
  const adoption = latestAdoption(store, source)
  if (!adoption || !node.artifact || !store.sameArtifact(adoption.descendant_commit, node.artifact))
    return undefined
  if (
    adoption.state !== "accepted" ||
    adoption.hold_reason !== null ||
    selectedAttemptID ||
    node.state !== "accepted" ||
    !node.artifact ||
    !adoption.id ||
    adoption.plan_id !== node.plan_id ||
    adoption.task_id !== node.task_id ||
    adoption.descendant_commit === adoption.old_artifact
  )
    return invalidAdoption(node.task_id)

  const plan = store.plan(adoption.plan_id)
  const task = store.repository.get(adoption.task_id)
  const attempt = validAttempt(store, source, adoption)
  if (
    !plan ||
    !["accepted", "cleanup-blocked"].includes(plan.state) ||
    !plan.artifact ||
    !store.sameArtifact(plan.artifact, adoption.combined_artifact) ||
    task?.revision !== adoption.task_revision ||
    task.provenance.projectDirectory !== store.repository.projectDirectory ||
    !attempt
  )
    return invalidAdoption(node.task_id)

  const input = PlanInput.parse(JSON.parse(plan.body))
  if (
    input.nodes.find((item) => item.taskID === task.id)?.revision !== task.revision ||
    !/^(?:v2:)?[a-f0-9]{64}$/.test(adoption.input_fingerprint)
  )
    return invalidAdoption(node.task_id)
  try {
    if (
      currentAdoptionInputFingerprint(store, task.provenance.projectID, plan, adoption) !==
      adoption.input_fingerprint
    )
      return invalidAdoption(node.task_id)
  } catch {
    return invalidAdoption(node.task_id)
  }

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
    return invalidAdoption(node.task_id)

  const taskChecks = verifiedAdoptionChecks(
    store,
    adoption,
    "task",
    task.proposal.verification,
    adoption.descendant_commit,
    adoption.task_workspace,
    event.taskChecks,
  )
  const combinedChecks = verifiedAdoptionChecks(
    store,
    adoption,
    "combined",
    input.verification,
    adoption.combined_artifact,
    adoption.combined_workspace,
    event.combinedChecks,
  )
  if (!taskChecks || !combinedChecks) return invalidAdoption(node.task_id)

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
    return invalidAdoption(node.task_id)

  return {
    artifact: node.artifact,
    attemptID: null,
    baseCommit: attempt.base_commit,
    workspace: attempt.workspace,
    adoptionQualification: {
      adoptionID: adoption.id,
      inputFingerprint: adoption.input_fingerprint,
      planRevision: plan.revision,
      taskRevision: task.revision,
      originalAttemptID: attempt.id,
      originalAttemptState: attempt.state,
      originalArtifact: attempt.artifact!,
      descendantCommit: adoption.descendant_commit,
      combinedArtifact: adoption.combined_artifact,
      taskCheckFingerprint: fingerprint(taskChecks),
      combinedCheckFingerprint: fingerprint(combinedChecks),
    },
  }
}
