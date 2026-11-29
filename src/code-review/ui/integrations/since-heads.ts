import type { CodeReviewReviewedBaseline } from "../../contract.ts"
import type { CodeReviewIntegration } from "../../integrations/contract.ts"
import type { SinceChoice } from "../model/since-options.ts"
import type { ReviewIntegrationsTransport } from "./transport.ts"

function matchesReviewedRange(
  baseline: CodeReviewReviewedBaseline,
  integration: CodeReviewIntegration,
) {
  return Boolean(
    baseline.identity.mode === "since" &&
    reviewedRangeMatchesIntegration(baseline, integration) &&
    hasProvenTargetRange(integration),
  )
}

function reviewedRangeMatchesIntegration(
  baseline: CodeReviewReviewedBaseline,
  integration: CodeReviewIntegration,
) {
  const identity = baseline.identity
  return (
    identity.projectID === integration.target?.projectID &&
    identity.taskID === integration.taskID &&
    identity.planID === integration.planID &&
    identity.attemptID === integration.attemptID &&
    identity.baseRevision === integration.targetBeforeRevision &&
    identity.headRevision === integration.targetAfterRevision
  )
}

function hasProvenTargetRange(integration: CodeReviewIntegration) {
  return (
    integration.lineage === "proven" &&
    Boolean(integration.target?.taskIDs.includes(integration.taskID))
  )
}

function followsRecordedOrder(from: CodeReviewIntegration, to: CodeReviewIntegration) {
  return (
    to.createdAt > from.createdAt ||
    (to.createdAt === from.createdAt && to.id.localeCompare(from.id) > 0)
  )
}

function headLabel(integration: CodeReviewIntegration): string {
  const target = integration.target!
  const pull = target.pullRequest?.number ? ` · PR #${target.pullRequest.number}` : ""
  const before = integration.targetBeforeRevision!.slice(0, 7)
  const after = integration.targetAfterRevision!.slice(0, 7)
  return `Landed · ${target.branch}${pull} · ${before} → ${after}`
}

/** Only offer newer proven ranges on the target that contains the reviewed baseline. */
export async function sinceLandedHeadChoices(input: {
  taskID: string
  baseComparisonID: string | undefined
  baselines: readonly CodeReviewReviewedBaseline[]
  integrations: readonly CodeReviewIntegration[]
  transport: ReviewIntegrationsTransport
  signal: AbortSignal
}): Promise<SinceChoice[]> {
  const { taskID, baseComparisonID, baselines, integrations, transport, signal } = input
  if (!baseComparisonID) return []
  const baseline = baselines.find(
    (candidate) =>
      candidate.comparisonID === baseComparisonID && candidate.identity.taskID === taskID,
  )
  if (!baseline) return []

  const candidates = integrations.filter(
    (integration) =>
      integration.taskID === taskID &&
      integration.target?.taskIDs.includes(taskID) &&
      matchesReviewedRange(baseline, integration),
  )
  let baseIntegration: CodeReviewIntegration | undefined
  for (const candidate of candidates) {
    signal.throwIfAborted()
    const result = await transport.resolve(taskID, candidate.id, signal)
    if (
      result.integration.id === candidate.id &&
      result.comparison.identity.comparisonID === baseComparisonID &&
      result.comparison.available
    ) {
      baseIntegration = result.integration
      break
    }
  }
  if (!baseIntegration?.target || baseIntegration.lineage !== "proven") return []

  return integrations
    .filter(
      (integration) =>
        integration.taskID === taskID &&
        integration.lineage === "proven" &&
        integration.target?.projectID === baseIntegration!.target!.projectID &&
        integration.target.id === baseIntegration!.target!.id &&
        integration.target.taskIDs.includes(taskID) &&
        Boolean(integration.targetBeforeRevision && integration.targetAfterRevision) &&
        followsRecordedOrder(baseIntegration!, integration),
    )
    .map((integration) => ({
      value: `integration:${integration.id}`,
      label: headLabel(integration),
    }))
}
