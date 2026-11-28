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
  if (identity.taskID !== request.taskID || identity.mode !== request.mode) return false
  switch (request.mode) {
    case "attempt":
      return identity.attemptID === request.attemptID
    case "plan":
      return identity.planID === request.planID
    case "since":
      return sinceSourceMatches(
        identity.baseRevision,
        identity.attemptID,
        request,
        revisions,
        baselines,
      )
    default:
      return true
  }
}

function sinceSourceMatches(
  baseRevision: string | null,
  headAttemptID: string | null,
  request: ResolveRequest,
  revisions: readonly Revision[],
  baselines: readonly CodeReviewReviewedBaseline[],
): boolean {
  if (headAttemptID !== request.headAttemptID) return false
  if (request.baseComparisonID) {
    const baseline = baselines.find((entry) => entry.comparisonID === request.baseComparisonID)
    return Boolean(baseline && baseRevision === baseline.identity.headRevision)
  }
  const baseline = revisions.find((entry) => entry.attemptID === request.baseAttemptID)
  return Boolean(
    request.baseAttemptID &&
    baseline?.artifactRevision &&
    baseline.artifactRevision === baseRevision,
  )
}
