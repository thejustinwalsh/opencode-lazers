import type { CodeReviewComparison } from "../../contract.ts"

export type ReviewPinState = "unbound" | "pending" | "current" | "outdated" | "unavailable"

/** Do not apply an old path or line until the resolver confirms the link's exact comparison. */
export function reviewPinState(input: {
  pinnedTarget: boolean
  pinnedComparisonID?: string
  requestReady: boolean
  loading: boolean
  resolved?: CodeReviewComparison
  requestMatches: boolean
}): ReviewPinState {
  if (!input.pinnedTarget) return "unbound"
  if (!input.requestReady || input.loading) return "pending"
  if (
    !input.pinnedComparisonID ||
    !input.resolved ||
    !input.requestMatches ||
    input.resolved.identity.comparisonID !== input.pinnedComparisonID
  )
    return "outdated"
  return input.resolved.available ? "current" : "unavailable"
}
