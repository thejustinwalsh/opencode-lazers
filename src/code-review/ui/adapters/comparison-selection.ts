import type { CodeReviewComparison, CodeReviewReviewedBaseline } from "../../contract.ts"
import { comparisonMatchesRequest } from "./comparison-request.ts"
import { reviewPinState } from "./navigation.ts"
import type { ResolveRequest } from "../transport.ts"
import type { Revision } from "../model/request.ts"

export type ComparisonSelectionState = {
  resolved?: CodeReviewComparison
  request?: ResolveRequest | null
  projectID?: string
  taskID?: string | null
  integrationID?: string
  integrationKey?: string
  revisions: readonly Revision[]
  baselines: readonly CodeReviewReviewedBaseline[]
}

export function selectedReviewComparison(input: ComparisonSelectionState) {
  const comparison = input.resolved
  if (!comparison || !matchesTaskProject(comparison, input)) return undefined
  if (input.integrationID) return matchesIntegrationSelection(input) ? comparison : undefined
  return input.request && matchesRequest(comparison, input) ? comparison : undefined
}

export function comparisonSelectionMismatch(input: ComparisonSelectionState): boolean {
  const comparison = input.resolved
  if (!comparison) return false
  if (input.integrationID)
    return !matchesTaskProject(comparison, input) || !matchesIntegrationSelection(input)
  return Boolean(
    input.request && (!matchesTaskProject(comparison, input) || !matchesRequest(comparison, input)),
  )
}

export function reviewTargetIsOutdated(
  input: ComparisonSelectionState & {
    target?: { pinned?: boolean; comparisonID?: string } | null
    loading: boolean
  },
) {
  const requestMatches = input.integrationID
    ? matchesIntegrationSelection(input)
    : Boolean(input.resolved && input.request && matchesRequest(input.resolved, input))
  return (
    reviewPinState({
      pinnedTarget: Boolean(input.target?.pinned || input.target?.comparisonID),
      ...(input.target?.comparisonID ? { pinnedComparisonID: input.target.comparisonID } : {}),
      requestReady: input.request !== undefined,
      loading: input.loading,
      ...(input.resolved ? { resolved: input.resolved } : {}),
      requestMatches,
    }) === "outdated"
  )
}

function matchesTaskProject(comparison: CodeReviewComparison, input: ComparisonSelectionState) {
  return (
    comparison.identity.projectID === input.projectID && comparison.identity.taskID === input.taskID
  )
}

function matchesRequest(comparison: CodeReviewComparison, input: ComparisonSelectionState) {
  return Boolean(
    input.request &&
    comparisonMatchesRequest(comparison, input.request, input.revisions, input.baselines),
  )
}

function matchesIntegrationSelection(input: ComparisonSelectionState) {
  return Boolean(
    input.taskID &&
    input.integrationID &&
    input.integrationKey === `${input.taskID}\u0000${input.integrationID}`,
  )
}
