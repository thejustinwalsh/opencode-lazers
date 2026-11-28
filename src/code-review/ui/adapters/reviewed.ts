import type {
  CodeReviewComparison,
  CodeReviewReviewedBaseline,
  CodeReviewReviewedPage,
} from "../../contract.ts"
import { sameComparisonIdentity } from "./identity.ts"

/** Reject a baseline page that crossed task boundaries or contains internally inconsistent rows. */
export function checkedReviewedPage(
  page: CodeReviewReviewedPage,
  taskID: string,
): CodeReviewReviewedPage | undefined {
  if (
    page.taskID !== taskID ||
    page.baselines.some(
      (baseline) =>
        baseline.taskID !== taskID ||
        baseline.identity.taskID !== taskID ||
        baseline.projectID !== baseline.identity.projectID ||
        baseline.comparisonID !== baseline.identity.comparisonID,
    )
  )
    return undefined
  return page
}

/** A mark is accepted only when the server confirms the exact comparison the user selected. */
export function checkedReviewedBaseline(
  baseline: CodeReviewReviewedBaseline,
  comparison: CodeReviewComparison,
): CodeReviewReviewedBaseline {
  if (
    baseline.taskID !== comparison.identity.taskID ||
    baseline.projectID !== comparison.identity.projectID ||
    baseline.comparisonID !== comparison.identity.comparisonID ||
    !sameComparisonIdentity(baseline.identity, comparison.identity)
  )
    throw new Error("The server marked a different comparison as reviewed.")
  return baseline
}
