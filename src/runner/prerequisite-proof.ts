import type { ChangeEvidence } from "./change-identity.ts"
import { containmentReason, evidenceContained } from "./integration-proof.ts"

export type PrerequisiteIntegrationRow = {
  plan_id: string
  project_directory: string
  state: string
  reason?: string | null
  artifact: string | null
  accepted_id: number | null
  accepted_version: number | null
  accepted_payload: string | null
  integration_id: number | null
  integration_version: number | null
  integration_payload: string | null
  invalidation_id: number | null
}

export type TaskPrerequisiteIntegrationRow = {
  plan_id: string
  task_id: string
  project_directory: string
  node_state: string
  artifact: string | null
  integration_id: number | null
  integration_payload: string | null
}

export type IntegrationDecision =
  | { status: "ready"; baseline: string }
  | { status: "waiting"; reason: string }
  | { status: "unknown"; reason: string }

export function prerequisitePlanAction(state: string) {
  if (state === "cancelling" || state === "cancelled")
    return "The runtime drops this cancelled edge and notifies the Architect; dependent work can continue. Cancelled workers are never restarted automatically."
  if (state === "accepted")
    return "The current Architect must integrate this accepted source before dependent work can continue."
  if (["blocked", "failed", "exhausted"].includes(state))
    return "The current Architect must resolve or replan this prerequisite; failed work is not restarted automatically."
  return "The prerequisite must complete and its source be integrated before dependent work can continue."
}

/** Stored change identity for an artifact SHA (tree, patch-id, change id, base tree), if any. */
export type ArtifactEvidenceLookup = (
  artifact: string,
) => (ChangeEvidence & { baseTree?: string | null }) | undefined

type Git = (directory: string, args: string[]) => Promise<string>
type PlanSourceProof = { planID: string; artifact: string; mergeCommit?: string }

const isCommitID = (value: unknown): value is string =>
  typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
function integrationArtifact(
  payload: Record<string, unknown>,
  original: string,
): string | undefined {
  if (payload.integrationReviewID === undefined) return original
  return isCommitID(payload.auditorFinalCommit) ? payload.auditorFinalCommit : undefined
}
function matchesIntegrationBranch(
  payload: Record<string, unknown>,
  branch: string,
  targetID?: string,
): boolean {
  return (
    typeof payload.branch === "string" &&
    payload.branch.trim() === branch &&
    (targetID === undefined || payload.targetID === targetID)
  )
}
function exactTaskPrerequisiteRows(
  prerequisites: readonly string[],
  rows: readonly TaskPrerequisiteIntegrationRow[],
): boolean {
  return (
    rows.length === prerequisites.length &&
    new Set(rows.map((row) => row.task_id)).size === prerequisites.length
  )
}

function planProofRowMatches(
  prerequisites: readonly string[],
  projectDirectory: string,
  row: PrerequisiteIntegrationRow,
) {
  return (
    prerequisites.includes(row.plan_id) &&
    row.project_directory === projectDirectory &&
    ["cleaning", "cleanup-blocked", "integrated"].includes(row.state) &&
    isCommitID(row.artifact) &&
    Number.isSafeInteger(row.accepted_id) &&
    Number.isSafeInteger(row.accepted_version) &&
    Number.isSafeInteger(row.integration_id) &&
    Number.isSafeInteger(row.integration_version) &&
    row.accepted_id !== null &&
    row.accepted_version !== null &&
    row.integration_id !== null &&
    row.integration_version !== null &&
    row.accepted_id < row.integration_id &&
    row.integration_version >= row.accepted_version &&
    (row.invalidation_id === null ||
      (Number.isSafeInteger(row.invalidation_id) && row.accepted_id > row.invalidation_id))
  )
}

function planProofRow(
  prerequisites: readonly string[],
  projectDirectory: string,
  row: PrerequisiteIntegrationRow,
): PlanSourceProof[] | undefined {
  if (!planProofRowMatches(prerequisites, projectDirectory, row)) return undefined
  let accepted: unknown
  let integration: unknown
  try {
    accepted = JSON.parse(row.accepted_payload ?? "") as unknown
    integration = JSON.parse(row.integration_payload ?? "") as unknown
  } catch {
    return undefined
  }
  if (!isRecord(accepted) || !isRecord(integration)) return undefined
  const artifact = integrationArtifact(integration, row.artifact!)
  if (
    accepted.artifact !== row.artifact ||
    integration.artifact !== row.artifact ||
    typeof integration.reason !== "string" ||
    !integration.reason.trim()
  )
    return undefined
  if (Array.isArray(integration.taskDeliveries))
    return taskDeliveryProof(row.plan_id, integration.taskDeliveries)
  if (
    !artifact ||
    typeof integration.branch !== "string" ||
    !integration.branch.trim() ||
    !isCommitID(integration.head)
  )
    return undefined
  return [{ planID: row.plan_id, artifact }]
}

function taskDeliveryProof(
  planID: string,
  landings: readonly unknown[],
): PlanSourceProof[] | undefined {
  if (!landings.length) return undefined
  const proof: PlanSourceProof[] = []
  for (const landing of landings) {
    if (!isRecord(landing) || !isCommitID(landing.reviewedCommit)) return undefined
    proof.push({
      planID,
      artifact: landing.reviewedCommit,
      mergeCommit: isCommitID(landing.mergeCommit) ? landing.mergeCommit : undefined,
    })
  }
  return proof
}

function taskProofRow(
  branch: string,
  targetID: string | undefined,
  projectDirectory: string,
  prerequisites: readonly string[],
  row: TaskPrerequisiteIntegrationRow,
): { artifact: string } | { reason: string } {
  const waiting = "A prerequisite task source has not been integrated."
  if (
    !prerequisites.includes(row.task_id) ||
    row.project_directory !== projectDirectory ||
    row.node_state !== "accepted" ||
    !isCommitID(row.artifact) ||
    !Number.isSafeInteger(row.integration_id) ||
    row.integration_id === null
  )
    return { reason: waiting }
  let payload: unknown
  try {
    payload = JSON.parse(row.integration_payload ?? "") as unknown
  } catch {
    return { reason: "A prerequisite task integration receipt is invalid." }
  }
  if (
    !isRecord(payload) ||
    payload.artifact !== row.artifact ||
    !matchesIntegrationBranch(payload, branch, targetID) ||
    !isCommitID(payload.head)
  )
    return { reason: "A prerequisite task integration receipt does not match its source." }
  const artifact = integrationArtifact(payload, row.artifact)
  if (!artifact)
    return { reason: "A prerequisite task review receipt is missing its corrected final commit." }
  return { artifact }
}

async function commitIsAncestor(directory: string, git: Git, commit: string, baseline: string) {
  try {
    await git(directory, ["merge-base", "--is-ancestor", commit, baseline])
    return true
  } catch {
    return false
  }
}

/** For ordinary artifacts, exact ancestry wins; otherwise the change identity decides. */
async function artifactIntegrated(
  directory: string,
  git: Git,
  artifact: string,
  baseline: string,
  lookup: ArtifactEvidenceLookup | undefined,
) {
  if (await commitIsAncestor(directory, git, artifact, baseline))
    return { status: "contained" as const, via: "ancestor" as const }
  return evidenceContained(directory, { ...lookup?.(artifact), commit: artifact }, baseline)
}

async function resolveBaseline(directory: string, git: Git, candidate: string | undefined) {
  const baseline = candidate ?? (await git(directory, ["rev-parse", "HEAD"]))
  if ((await git(directory, ["rev-parse", `${baseline}^{commit}`])) !== baseline) return undefined
  return isCommitID(baseline) ? baseline : undefined
}

/** One decision's durable evidence and fresh Git proof; never cached across decisions. */
export async function evaluatePrerequisiteIntegration(
  directory: string,
  prerequisites: readonly string[],
  rows: readonly PrerequisiteIntegrationRow[],
  git: Git,
  candidateBaseline?: string,
  lookup?: ArtifactEvidenceLookup,
  onUnproven?: (reason: string) => void,
  /** Rows belong to the project; `directory` is the checkout that proves them (a plan home). */
  projectDirectory = directory,
): Promise<string | undefined> {
  if (
    !prerequisites.length ||
    new Set(prerequisites).size !== prerequisites.length ||
    rows.length !== prerequisites.length
  )
    return undefined
  const proof: PlanSourceProof[] = []
  for (const row of rows) {
    const candidate = planProofRow(prerequisites, projectDirectory, row)
    if (!candidate) return undefined
    proof.push(...candidate)
  }
  let baseline: string | undefined
  try {
    baseline = await resolveBaseline(directory, git, candidateBaseline)
  } catch {
    return undefined
  }
  if (!baseline) return undefined

  for (const row of proof) {
    // Use the verified merge only as an exact ancestor. If it is missing or
    // outside the checkout history, the original reviewed-source proof still applies.
    if (row.mergeCommit && (await commitIsAncestor(directory, git, row.mergeCommit, baseline)))
      continue
    const result = await artifactIntegrated(directory, git, row.artifact, baseline, lookup)
    if (result.status !== "contained") {
      onUnproven?.(
        containmentReason(result, `Plan ${row.planID.slice(0, 8)} source`, "the selected checkout"),
      )
      return undefined
    }
  }
  return baseline
}

/** Fresh task-level source proof; unlike plan prerequisites this does not require cleanup. */
export async function evaluateTaskPrerequisiteIntegration(
  directory: string,
  branch: string,
  prerequisites: readonly string[],
  rows: readonly TaskPrerequisiteIntegrationRow[],
  git: Git,
  candidateBaseline?: string,
  lookup?: ArtifactEvidenceLookup,
  targetID?: string,
  projectDirectory = directory,
): Promise<IntegrationDecision> {
  if (!prerequisites.length || new Set(prerequisites).size !== prerequisites.length)
    return { status: "waiting", reason: "Task dependencies are incomplete." }
  if (!exactTaskPrerequisiteRows(prerequisites, rows))
    return { status: "waiting", reason: "A prerequisite task source has not been integrated." }

  const proof: Array<{ taskID: string; artifact: string }> = []
  for (const row of rows) {
    const candidate = taskProofRow(branch, targetID, projectDirectory, prerequisites, row)
    if ("reason" in candidate) return { status: "waiting", reason: candidate.reason }
    proof.push({ taskID: row.task_id, artifact: candidate.artifact })
  }

  let baseline: string | undefined
  try {
    baseline = await resolveBaseline(directory, git, candidateBaseline)
  } catch {
    return { status: "unknown", reason: "The selected checkout ancestry could not be read." }
  }
  if (!baseline)
    return {
      status: "waiting",
      reason: "The selected checkout is not a valid integrated baseline.",
    }

  for (const row of proof) {
    const result = await artifactIntegrated(directory, git, row.artifact, baseline, lookup)
    if (result.status !== "contained")
      return {
        status: "waiting",
        reason:
          result.status === "ambiguous"
            ? containmentReason(
                result,
                `Task ${row.taskID.slice(0, 8)} source`,
                "the selected checkout",
              )
            : `Task ${row.taskID.slice(0, 8)} source is not present in the selected checkout.`,
      }
  }
  return { status: "ready", baseline }
}
