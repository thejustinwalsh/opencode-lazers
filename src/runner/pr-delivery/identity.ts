import { sameObservedPullRequest } from "../../code-review/integrations/pr-identity.ts"
import type { PrDeliveryObservation, PrDeliveryRow } from "./store.ts"

export function deliveryPullRequest(
  row: Pick<PrDeliveryRow, "pullRequestID" | "pullRequestNumber" | "pullRequestURL">,
) {
  return { id: row.pullRequestID, number: row.pullRequestNumber, url: row.pullRequestURL }
}

export function matchesPullRequestObservation(
  recorded: { id?: string; number: number | null; url: string },
  observed: Pick<
    PrDeliveryObservation,
    "repository" | "pullRequestNumber" | "pullRequestID" | "pullRequestURL"
  >,
): boolean {
  // Older observations may have only a PR address, not a node ID.
  if (!observed.pullRequestURL) return false
  return sameObservedPullRequest(
    { ...recorded, id: recorded.id ?? observed.pullRequestID ?? "" },
    {
      id: observed.pullRequestID ?? recorded.id ?? "",
      number: observed.pullRequestNumber,
      url: observed.pullRequestURL,
    },
    observed.repository,
  )
}

export function sameObservedDeliveryPullRequest(
  before: PrDeliveryObservation,
  after: PrDeliveryObservation,
): boolean {
  return (
    !!before.pullRequestURL &&
    (before.pullRequestID === undefined || after.pullRequestID !== undefined) &&
    matchesPullRequestObservation(
      { id: before.pullRequestID, number: before.pullRequestNumber, url: before.pullRequestURL },
      after,
    )
  )
}
