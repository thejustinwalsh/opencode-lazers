import type { CodeReviewResolver } from "../comparisons/resolver.ts"
import type { CodeReviewIntegration } from "../integrations/contract.ts"
import type { CodeReviewIntegrationStore } from "../integrations/store.ts"
import type { CodeReviewThread } from "./contract.ts"
import { locateReviewAnchor } from "./relocation.ts"

type NavigationInput = {
  integrations: CodeReviewIntegrationStore
  resolver: CodeReviewResolver
  thread: CodeReviewThread
  taskID: string
  taskReference: string
  signal: AbortSignal
}

function matchesTarget(integration: CodeReviewIntegration, projectID: string): boolean {
  return Boolean(
    integration.target &&
    integration.target.projectID === projectID &&
    integration.target.taskIDs.includes(integration.taskID),
  )
}

function matchesComparison(
  comparison: NonNullable<ReturnType<CodeReviewResolver["store"]["comparison"]>>,
  integration: CodeReviewIntegration,
  projectID: string,
): boolean {
  if (!comparison.available || comparison.identity.projectID !== projectID) return false
  if (comparison.identity.taskID !== integration.taskID) return false
  if (integration.targetBeforeRevision === null || integration.targetAfterRevision === null)
    return false
  return (
    comparison.identity.baseRevision === integration.targetBeforeRevision &&
    comparison.identity.headRevision === integration.targetAfterRevision
  )
}

function isActualComparison(
  input: NavigationInput,
  integration: CodeReviewIntegration,
  comparisonID: string | null,
): boolean {
  if (!comparisonID || !matchesTarget(integration, input.resolver.projectID)) return false
  const comparison = input.resolver.store.comparison(comparisonID)
  return comparison ? matchesComparison(comparison, integration, input.resolver.projectID) : false
}

async function navigationItem(input: NavigationInput, integration: CodeReviewIntegration) {
  const comparisonID = input.integrations.comparisonID(integration.id) ?? null
  const actual = isActualComparison(input, integration, comparisonID)
  const location =
    actual && comparisonID
      ? await locateReviewAnchor(input.resolver, input.thread, comparisonID, input.signal)
      : { status: "unavailable" as const }
  return {
    integrationID: integration.id,
    targetID: integration.target?.id ?? null,
    lineage: integration.lineage,
    comparisonID: actual ? comparisonID : null,
    baseRevision: actual ? integration.targetBeforeRevision : null,
    headRevision: actual ? integration.targetAfterRevision : null,
    location,
  }
}

/** Only persisted, revision-matching actual target comparisons are navigation evidence. */
export async function reviewIntegrationNavigation(input: NavigationInput) {
  const page = input.integrations.integrations(input.taskID, 50)
  const items = await Promise.all(page.integrations.map((entry) => navigationItem(input, entry)))
  input.signal.throwIfAborted()
  return {
    taskID: input.taskID,
    taskReference: input.taskReference,
    integrations: items,
    nextCursor: page.nextCursor,
  }
}
