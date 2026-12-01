import { isDeepStrictEqual } from "node:util"
import { sameProject } from "../../project-key.ts"
import { RetainedVerificationSchema } from "../retained-verification/schema.ts"
import type { RetainedVerification } from "../retained-verification/schema.ts"
import type { AdoptionRow, AttemptRow, NodeRow, RunnerStore } from "../store.ts"
import {
  adoptedIntegrationSource,
  latestCandidateAdoption,
  type AdoptionIntegrationQualification,
} from "./adopted-source.ts"
import type { IntegrationTaskSource } from "./task-sources.ts"

type LatestQualification = {
  id: string
  state: string
  operation: RetainedVerification
}

/** A retained candidate is not an attempt result. Its original native binding stays historical. */
export type AcceptedIntegrationSource = {
  planID: string
  taskID: string
  artifact: string
  attemptID: string | null
  baseCommit: string
  workspace: string
  qualification?: {
    operationID: string
    planRevision: number
    taskRevision: number
    originalAttemptID: string
    originalArtifact: string
    originalSessionID: string
    originalMessageID: string
    originalWorkspace: string
  }
  adoptionQualification?: AdoptionIntegrationQualification
}

function latestQualification(store: RunnerStore, node: NodeRow): LatestQualification | undefined {
  // Read only the current call for this task. A failed, cancelled or different call cannot
  // lend an older acceptance to the candidate. Cleanup does not revoke qualification.
  const row = store.repository.read((db) => {
    const present = db
      .query("SELECT 1 FROM sqlite_master WHERE name='runner_retained_verifications'")
      .get()
    return present
      ? db
          .query<{ id: string; state: string; payload: string }, [string, string, string]>(
            `SELECT id,state,payload FROM runner_retained_verifications
             WHERE project_directory=? AND plan_id=? AND task_id=? ORDER BY rowid DESC LIMIT 1`,
          )
          .get(store.repository.projectDirectory, node.plan_id, node.task_id)
      : null
  })
  if (!row) return undefined
  const operation = RetainedVerificationSchema.parse(JSON.parse(row.payload))
  return { id: row.id, state: row.state, operation }
}

function adoptionRequestedLater(
  store: RunnerStore,
  node: NodeRow,
  adoption: AdoptionRow,
  retained: LatestQualification,
): boolean {
  const { plan_id: planID, task_id: taskID } = node
  const adoptedRequest = store.latestTransitionEntry<{ adoptionID?: string }>(
    planID,
    taskID,
    "DESCENDANT_ADOPTION_REQUESTED",
  )
  const retainedRequest = store.latestTransitionEntry<{ operationID?: string }>(
    planID,
    taskID,
    "RETAINED_VERIFICATION_REQUESTED",
  )
  const { operation } = retained
  // These requests are recorded in the same transactions as their operation rows.
  // The shared transition sequence orders them even across a clock rollback.
  if (
    adoptedRequest?.payload?.adoptionID !== adoption.id ||
    retainedRequest?.payload?.operationID !== retained.id ||
    operation.id !== retained.id ||
    operation.planID !== planID ||
    operation.taskID !== taskID ||
    operation.projectDirectory !== store.repository.projectDirectory
  )
    throw new Error(`Cannot prove current qualification request order for accepted task ${taskID}`)
  return adoptedRequest.id > retainedRequest.id
}

function qualificationTaskCurrent(
  store: RunnerStore,
  node: NodeRow,
  operation: RetainedVerification,
) {
  const plan = store.plan(node.plan_id)
  const task = store.repository.get(node.task_id)
  if (!plan || !task || store.repository.taskDisposition(node.task_id)) return false
  const expected = {
    projectDirectory: store.repository.projectDirectory,
    planID: node.plan_id,
    taskID: node.task_id,
    artifact: node.artifact,
    planRevision: plan.revision,
    taskRevision: task.revision,
    failureReason: null,
  }
  const actual = {
    projectDirectory: operation.projectDirectory,
    planID: operation.planID,
    taskID: operation.taskID,
    artifact: operation.artifact,
    planRevision: operation.planRevision,
    taskRevision: operation.taskRevision,
    failureReason: operation.failureReason,
  }
  return (
    isDeepStrictEqual(actual, expected) &&
    sameProject(operation.projectID, task.provenance.projectID) &&
    task.provenance.projectDirectory === operation.projectDirectory
  )
}

function qualificationAttemptCurrent(
  store: RunnerStore,
  node: NodeRow,
  operation: RetainedVerification,
  attempt: AttemptRow,
) {
  const originalArtifact =
    operation.external?.previousArtifact ?? operation.repair?.previousArtifact ?? operation.artifact
  return isDeepStrictEqual(
    {
      planID: attempt.plan_id,
      taskID: attempt.task_id,
      latestAttemptID: store.latestAttemptID(node.plan_id, node.task_id),
      sessionID: attempt.session_id,
      messageID: attempt.message_id,
      workspace: attempt.workspace,
      state: attempt.state,
      artifact: attempt.artifact,
    },
    {
      planID: node.plan_id,
      taskID: node.task_id,
      latestAttemptID: attempt.id,
      sessionID: operation.originalSessionID,
      messageID: operation.originalMessageID,
      workspace: operation.originalWorkspace,
      state: "failed",
      artifact: originalArtifact,
    },
  )
}

function qualifiedSource(
  store: RunnerStore,
  source: IntegrationTaskSource,
  latest: LatestQualification,
) {
  const { node } = source
  const { operation } = latest
  const attempt = store.attempt(operation.attemptID)
  if (
    latest.id !== operation.id ||
    latest.state !== "accepted" ||
    operation.state !== "accepted" ||
    !attempt ||
    !qualificationTaskCurrent(store, node, operation) ||
    !qualificationAttemptCurrent(store, node, operation, attempt)
  )
    throw new Error(
      `Accepted task ${node.task_id} has no current accepted retained qualification or descendant adoption`,
    )
  return {
    planID: node.plan_id,
    taskID: node.task_id,
    artifact: operation.artifact,
    attemptID: attempt.artifact === operation.artifact ? attempt.id : null,
    baseCommit: attempt.base_commit,
    workspace: operation.originalWorkspace,
    qualification: {
      operationID: operation.id,
      planRevision: operation.planRevision,
      taskRevision: operation.taskRevision,
      originalAttemptID: attempt.id,
      originalArtifact: attempt.artifact!,
      originalSessionID: operation.originalSessionID,
      originalMessageID: operation.originalMessageID,
      originalWorkspace: operation.originalWorkspace,
    },
  } satisfies AcceptedIntegrationSource
}

function directAttemptSource(
  source: IntegrationTaskSource,
  taskID: string,
): AcceptedIntegrationSource | undefined {
  const attempt = source.attempts[0]
  if (source.attempts.length !== 1 || attempt?.state !== "accepted") return undefined
  return {
    planID: source.node.plan_id,
    taskID,
    artifact: source.node.artifact!,
    attemptID: attempt.id,
    baseCommit: attempt.base_commit,
    workspace: attempt.workspace,
  }
}

function retainedQualifiedSource(
  store: RunnerStore,
  source: IntegrationTaskSource,
  taskID: string,
  selectedAttemptID: string | undefined,
  retained: LatestQualification,
): AcceptedIntegrationSource {
  if (source.attempts.length > 1)
    throw new Error(
      `Accepted task ${taskID} has multiple matching attempts; specify integrationAttempts`,
    )
  const qualified = qualifiedSource(store, source, retained)
  if (selectedAttemptID && selectedAttemptID !== qualified.attemptID)
    throw new Error(`The selected attempt of ${taskID} does not hold its accepted artifact`)
  return qualified
}

function sourceWithoutQualification(
  source: IntegrationTaskSource,
  taskID: string,
  selectedAttemptID: string | undefined,
): AcceptedIntegrationSource {
  const attempt = source.attempts[0]
  if (source.attempts.length > 1)
    throw new Error(
      `Accepted task ${taskID} has multiple matching attempts; specify integrationAttempts`,
    )
  if (attempt?.state !== "accepted") {
    if (!attempt && selectedAttemptID)
      throw new Error(`The selected attempt of ${taskID} does not hold its accepted artifact`)
    throw new Error(
      `Accepted task ${taskID} has no current accepted retained qualification or descendant adoption`,
    )
  }
  return {
    planID: source.node.plan_id,
    taskID,
    artifact: source.node.artifact!,
    attemptID: attempt.id,
    baseCommit: attempt.base_commit,
    workspace: attempt.workspace,
  }
}

/** Shared by review staging, managed preparation and the transaction's source recheck. */
export function acceptedIntegrationSource(
  store: RunnerStore,
  source: IntegrationTaskSource | undefined,
  taskID: string,
  selectedAttemptID?: string,
  projectID?: string,
): AcceptedIntegrationSource {
  if (source?.node.state !== "accepted" || !source.node.artifact)
    throw new Error(`Only accepted task artifacts can be recorded as integrated: ${taskID}`)
  const direct = directAttemptSource(source, taskID)
  if (direct) return direct

  const retained = latestQualification(store, source.node)
  const adoption = latestCandidateAdoption(store, source)
  if (adoption && (!retained || adoptionRequestedLater(store, source.node, adoption, retained)))
    return {
      planID: source.node.plan_id,
      taskID,
      ...adoptedIntegrationSource(store, source, adoption, selectedAttemptID, projectID),
    }

  if (retained) return retainedQualifiedSource(store, source, taskID, selectedAttemptID, retained)
  return sourceWithoutQualification(source, taskID, selectedAttemptID)
}

/** Resource cleanup is deliberately absent from this identity. */
export function sameIntegrationSource(
  before: AcceptedIntegrationSource,
  after: AcceptedIntegrationSource,
): boolean {
  return isDeepStrictEqual(before, after)
}
