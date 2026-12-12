import { GitObservations } from "./git-observations.ts"
import { type CleanupAuditDiagnostics } from "./cleanup-audit.ts"
import { type BaseReach, type IntegrationProof } from "./integration-proof.ts"
import type { MergedDeliveryEvidence } from "./integration/merged-delivery.ts"
import type { MergedCloseoutReview, ReviewLanding } from "./integration-review/gate.ts"
import type { ManagedTargetIntegration } from "./integration/target.ts"
import type { CommandInput as PlanCommand } from "./schema.ts"
import type { AttemptRow } from "./store.ts"
import type { ReviewInputBinding, ReviewInputEvidence } from "./review-input.ts"
import type { StartupAbsenceEvidence, StartupWorktreeFailureEvidence } from "./startup-recovery.ts"
import type { HostSession } from "./host.ts"
import { ModelPolicy } from "./schema.ts"
import type { RetainedVerification } from "./retained-verification/schema.ts"
import { fallowOutcome } from "./fallow-check.ts"
import type { FallowReviewResult } from "../audit/review.ts"
import type { FallowDisposition } from "../audit/contract.ts"
import { lstatSync } from "node:fs"
import { fingerprint } from "../identity.ts"
import { checkResourcesSettled, type RunnerCheckReceipt } from "./artifacts.ts"
import type { EffectRow } from "./store.ts"
import type { VerificationActivity } from "./verification-activities.ts"

export const messageID = () => `msg_${crypto.randomUUID().replaceAll("-", "")}`

export const sessionID = () => `ses_${crypto.randomUUID().replaceAll("-", "")}`

export const isCommitID = (value: unknown): value is string =>
  typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const verificationTimingFields = new Set(["timeoutMs", "inactivityTimeoutMs", "hardTimeoutMs"])
const verificationCheckIdentity = (check: unknown): unknown =>
  isRecord(check)
    ? Object.fromEntries(
        Object.entries(check).filter(([key]) => !verificationTimingFields.has(key)),
      )
    : check
export const sameVerificationCheckIdentity = (left: unknown, right: unknown): boolean =>
  fingerprint(verificationCheckIdentity(left)) === fingerprint(verificationCheckIdentity(right))

export function actualCheckResultFromEffect(
  effect: Pick<EffectRow, "receipt">,
): RunnerCheckReceipt | undefined {
  if (!effect.receipt) return undefined
  try {
    const envelope: unknown = JSON.parse(effect.receipt)
    if (!isRecord(envelope)) return undefined
    if (isRecord(envelope.check)) return envelope.check as unknown as RunnerCheckReceipt
    if (isRecord(envelope.result) && isRecord(envelope.result.check))
      return envelope.result.check as unknown as RunnerCheckReceipt
    return undefined
  } catch {
    return undefined
  }
}

export function checkSettlementProblem(activity: VerificationActivity): string | undefined {
  if (activity.state === "failed") return errorText(activity.error)
  if (activity.state !== "completed") return "Verification is still running"
  if (activity.metadata.kind === "retained-advance") return undefined
  const summary = activity.summary as CheckActivitySummary | undefined
  if (!summary) return "Verification has no final receipt"
  return summary.settlementProblem
}

/** What a completed check activity keeps: whether its resources settled, not the receipt. */
export type CheckActivitySummary = { settlementProblem: string | undefined }
export function summarizeCheckReceipt(
  receipt: RunnerCheckReceipt | undefined,
): CheckActivitySummary | undefined {
  if (!receipt) return undefined
  return {
    settlementProblem: checkResourcesSettled(receipt)
      ? undefined
      : `Command exited ${receipt.exitCode ?? "unknown"} with timedOut=${receipt.timedOut}; subprocess cleanup remains uncertain: ${receipt.processCleanup?.detail ?? "process-tree settlement was not confirmed"}`,
  }
}

export const errorText = (error: unknown) =>
  error instanceof Error ? error.message || String(error) : String(error)

export function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return false
    throw error
  }
}

export const WORKTREE_CLEANUP_FALLBACK_MS = 60_000
/** A live-activity blocker (running shell, busy session) is cheap to re-observe. */
export const WORKTREE_CLEANUP_LIVE_RETRY_MS = 5_000

/** Verification effects only read the candidate; a missing receipt means run the check again. */
export function isRerunnableEffect(kind: string): boolean {
  return kind.startsWith("verify:") || kind.startsWith("graph-verify:") || kind === "mechanical-fix"
}

export type StartupRecoveryAuthorization = {
  schema: "lazers-worktree-startup-authorization/v1"
  recoveryID: string
  sourceEffectID: string
  settlementRequestID: string
  requestID: string
  owner: string
  planVersion: number
  planRevision: number
  taskID: string
  attemptID: string
  sessionID: string
  messageID: string
  workspace: string
  base: string
  policy: string
}

export type WorkerObservationFence = {
  planID: string
  planVersion: number
  planState: string
  owner: string
  reconcileRequestID: number
  taskID: string
  attemptID: string
  attemptState: string
  sessionID: string
  workspace: string
  messageID: string
  policy: string
  nodeState: string
  nodeVersion: number
}

/** A re-runnable effect that was replaced for lack of a receipt; it no longer holds anything. */
export function effectSuperseded(effect: EffectRow): boolean {
  if (effect.state !== "failed" || !effect.receipt) return false
  try {
    return (JSON.parse(effect.receipt) as { superseded?: unknown }).superseded === true
  } catch {
    return false
  }
}

/** The `task-accepted` outcome's Fallow field: only when something remains to report. */
export function fallowAcceptance(
  review: FallowReviewResult | undefined,
  dispositions?: FallowDisposition[],
) {
  const fallow = fallowOutcome(review, dispositions)
  return fallow ? { fallow } : {}
}

export type RetainedRepairRecord = {
  operationID: string
  attemptID: string
  previousMessageID: string
  repairMessageID: string
  messageID: string
  nativeInputID: string
  nativeAssignmentID: string
  admissionInputID: string
  admissionAssignmentID: string
  continued: boolean
  terminalOutcome?: "interrupted" | "succeeded" | "failed"
  owner: string
  sessionID: string
  workspace: string
  route: unknown
  defect: string
}

export type PlanFallowContext = {
  participantTaskIDs: string[]
  workspace: string
  artifact: string
  baseCommit: string
  sourceGeneration: string | undefined
  verificationEpoch: number
}

export type RetainedVerificationSeed = RetainedVerification

export type RetainedRepairSeed = {
  taskID: string
  attemptID: string
  artifact: string
  previousMessageID: string
  nativeInputID: string
  messageID: string
  operationID: string
  owner: string
  sessionID: string
  workspace: string
  model: ModelPolicy
  workerObservation: string
}

export type AdoptionSeed = {
  taskID: string
  taskRevision: number
  attemptID: string
  nodeState: string
  attemptState: string
  oldArtifact: string
  descendantCommit: string
  targetBranch: string
  landingHead: string
  reviewedBaseline: string
  candidateTree: string
  candidateIndex?: string
  candidateWorkspace?: string
  environmentIdentity: string
  inputFingerprint: string
  reason: string
  combinedArtifact: string
}

export type CommandContext = {
  command: PlanCommand
  caller: string
  callerIsArchitect: boolean
  baseVersion: number
  continuedOwner: string | undefined
  returnWorker?: {
    attemptID: string
    inputID: string
    sessionID: string
    replaceSession: boolean
    scopePaths?: string[]
  }
  configuredWorkers: ReadonlyMap<string, ModelPolicy | undefined>
  ownerSession: HostSession | null | undefined
  preflight: {
    bases: Map<string, BaseReach>
    integration: IntegrationProof | undefined
    managedTargetIntegration?: ManagedTargetIntegration
    review?: ReviewLanding
    mergedDelivery?: MergedDeliveryEvidence
    mergedCloseoutReview?: MergedCloseoutReview
  }
  terminalContinuation:
    { attemptID: string; messageID: string; inputID: string; worker: HostSession } | undefined
  terminalRepairContinuation: { operationID: string; owner: string } | undefined
  adoptionSeed: AdoptionSeed | undefined
  retainedVerificationSeed: RetainedVerificationSeed | undefined
  retainedRepair: RetainedRepairSeed | undefined
  reviewInput: { binding: ReviewInputBinding; evidence: ReviewInputEvidence } | undefined
  startupSettlement:
    | {
        attempt: AttemptRow
        effect: EffectRow
        failure: StartupWorktreeFailureEvidence
        evidence: StartupAbsenceEvidence
      }
    | undefined
  cleanupDiagnostics: CleanupAuditDiagnostics | undefined
  obs: GitObservations
}

/** The shared checkout head when the Architect returned an accepted assignment. */
export function sharedReturnBase(attempt: Pick<AttemptRow, "policy">): string | undefined {
  const { sharedReturnBase: base } = JSON.parse(attempt.policy) as { sharedReturnBase?: unknown }
  return typeof base === "string" && isCommitID(base) ? base : undefined
}

/** The workspace paths already dirty when an attempt started, recorded in its policy. */
export function workspaceBaselinePaths(attempt: Pick<AttemptRow, "policy">): string[] {
  try {
    const parsed = JSON.parse(attempt.policy) as { workspaceBaseline?: { paths?: unknown } }
    const paths = parsed.workspaceBaseline?.paths
    return Array.isArray(paths)
      ? paths.filter((path): path is string => typeof path === "string")
      : []
  } catch {
    return []
  }
}

/**
 * Baseline paths the worker did not select for commit stay attested exclusions: files that were
 * dirty before the attempt started belong to the workspace, not to the worker's handoff. Paths the
 * worker selected stay the worker's, and the dirty set is re-read by the caller because the
 * branch may have advanced since dispatch.
 */
export function withBaselineAttestation(
  commitPaths: readonly string[] | undefined,
  authoredLeavePaths: readonly string[] | undefined,
  baselinePaths: readonly string[],
  stillDirty: readonly string[],
): readonly string[] | undefined {
  if (!baselinePaths.length) return authoredLeavePaths
  const selected = new Set(commitPaths ?? [])
  const dirty = new Set(stillDirty)
  const authored = new Set(authoredLeavePaths ?? [])
  const baseline = baselinePaths.filter(
    (path) => dirty.has(path) && !selected.has(path) && !authored.has(path),
  )
  if (!baseline.length) return authoredLeavePaths
  return [...new Set([...(authoredLeavePaths ?? []), ...baseline])]
}
