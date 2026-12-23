import type { CodeReviewComparison } from "../../../../../src/code-review/contract.ts"
import type { ResolveRequest } from "../transport.ts"

/** Reject a resolve response that does not represent the selected task, project, and revision. */
export function checkedComparison(
  comparison: CodeReviewComparison,
  request: ResolveRequest,
  projectID: string,
): CodeReviewComparison {
  const identity = comparison.identity
  const matchesSelection = request.comparisonID
    ? identity.projectID === projectID &&
      identity.taskID === request.taskID &&
      identity.comparisonID === request.comparisonID
    : identity.projectID === projectID &&
      identity.taskID === request.taskID &&
      identity.mode === request.mode &&
      (request.mode !== "attempt" || identity.attemptID === request.attemptID) &&
      (request.mode !== "plan" || identity.planID === request.planID) &&
      (request.mode !== "since" ||
        request.headComparisonID !== undefined ||
        identity.attemptID === request.headAttemptID) &&
      (request.mode !== "live" || !request.attemptID || identity.attemptID === request.attemptID)
  if (!matchesSelection)
    throw new Error("The server returned a comparison for a different project or selection.")
  return comparison
}
