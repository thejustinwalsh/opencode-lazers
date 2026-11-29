import type { CodeReviewComparison, CodeReviewReviewedBaseline } from "../../contract.ts"
import type { ResolveRequest } from "../transport.ts"
import type { Revision } from "../model/request.ts"

/** Confirm that the resolved server response still names the selected review source. */
export function comparisonMatchesRequest(
  comparison: CodeReviewComparison,
  request: ResolveRequest,
  revisions: readonly Revision[] = [],
  baselines: readonly CodeReviewReviewedBaseline[] = [],
): boolean {
  const identity = comparison.identity
  if (request.comparisonID)
    return identity.taskID === request.taskID && identity.comparisonID === request.comparisonID
  if (identity.taskID !== request.taskID || identity.mode !== request.mode) return false
  switch (request.mode) {
    case "attempt":
      return identity.attemptID === request.attemptID
    case "plan":
      return identity.planID === request.planID
    case "since":
      return sinceSourceMatches(identity, request, revisions, baselines)
    default:
      return true
  }
}

function sinceSourceMatches(
  identity: CodeReviewComparison["identity"],
  request: ResolveRequest,
  revisions: readonly Revision[],
  baselines: readonly CodeReviewReviewedBaseline[],
): boolean {
  if (request.headComparisonID) return reviewedSincePairMatches(identity, request, baselines)
  return attemptSinceMatches(identity, request, revisions, baselines)
}

function reviewedSincePairMatches(
  identity: CodeReviewComparison["identity"],
  request: ResolveRequest,
  baselines: readonly CodeReviewReviewedBaseline[],
): boolean {
  const base = baselines.find((entry) => entry.comparisonID === request.baseComparisonID)
  const head = baselines.find((entry) => entry.comparisonID === request.headComparisonID)
  return Boolean(
    base &&
    head &&
    base.identity.headRevision === identity.baseRevision &&
    head.identity.headRevision === identity.headRevision,
  )
}

function attemptSinceMatches(
  identity: CodeReviewComparison["identity"],
  request: ResolveRequest,
  revisions: readonly Revision[],
  baselines: readonly CodeReviewReviewedBaseline[],
): boolean {
  if (identity.attemptID !== request.headAttemptID) return false
  if (request.baseComparisonID) {
    const baseline = baselines.find((entry) => entry.comparisonID === request.baseComparisonID)
    return Boolean(baseline && identity.baseRevision === baseline.identity.headRevision)
  }
  const baseline = revisions.find((entry) => entry.attemptID === request.baseAttemptID)
  return Boolean(
    request.baseAttemptID &&
    baseline?.artifactRevision &&
    baseline.artifactRevision === identity.baseRevision,
  )
}
