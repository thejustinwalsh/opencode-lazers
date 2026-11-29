import {
  selectedReviewComparison,
  type ComparisonSelectionState,
} from "../adapters/comparison-selection.ts"

/** Never associate metadata with a loading, stale, or rejected comparison. */
export function planScopeComparison(
  input: ComparisonSelectionState & { loading: boolean; outdated: boolean },
) {
  if (input.loading || input.outdated || input.integrationID || input.request?.mode !== "plan")
    return undefined
  return selectedReviewComparison(input)
}
