import type { CodeReviewComparison } from "../../../../../src/code-review/contract.ts"
import type { CodeReviewIntegrationTarget } from "../../../../../src/code-review/integrations/contract.ts"
import type { ReviewIntegrationsTransport } from "./transport.ts"

export type PlanScopeAssociation =
  | {
      status: "available"
      target: CodeReviewIntegrationTarget
      baseRevision: string
      headRevision: string
    }
  | { status: "unavailable"; reason: string }
  | { status: "home" }

const MISMATCHED_BASE = "The registered target base differs from this pinned plan comparison."

export function planScopeSummary(
  association: PlanScopeAssociation | undefined,
  loading: boolean,
  error?: string,
): string {
  if (error) return `Plan/PR scope · ${error}`
  if (loading) return "Plan/PR scope · resolving the selected local range…"
  if (!association) return "Plan/PR scope · native target unavailable."
  if (association.status === "home") return "Plan home fallback · no registered target"
  if (association.status === "unavailable") return `Plan/PR scope · ${association.reason}`
  const { delivery, stack } = association.target
  const stackNumber = delivery ? delivery.currentStackNumber : stack?.stackNumber
  return [
    `Plan/PR scope · local branch ${association.target.branch}`,
    `local ${association.baseRevision.slice(0, 7)} → ${association.headRevision.slice(0, 7)}`,
    association.target.pullRequest ? undefined : "no PR attached",
    delivery && `PR #${delivery.pullRequestNumber} · ${delivery.state}`,
    delivery?.currentBaseBranch && `remote base ${delivery.currentBaseBranch}`,
    stackNumber && `stack #${stackNumber}`,
    delivery?.currentBelowPullRequest && `parent PR #${delivery.currentBelowPullRequest}`,
    delivery?.currentAbovePullRequest && `child PR #${delivery.currentAbovePullRequest}`,
    delivery?.lastStackNumber &&
      delivery.lastStackNumber !== stackNumber &&
      `previous stack #${delivery.lastStackNumber}`,
    delivery?.reason,
    stack?.stackNumber === stackNumber && stack?.lastError,
    stack?.stackNumber === stackNumber &&
      stack?.selectedUpper &&
      `merge through PR #${stack.selectedUpper}`,
  ]
    .filter(Boolean)
    .join(" · ")
}

/** Read target metadata through the existing registered integration contract, never a UI-side store. */
export async function resolvePlanScopeAssociation(input: {
  comparison: CodeReviewComparison
  projectID: string
  integrations: ReviewIntegrationsTransport
  signal: AbortSignal
}): Promise<PlanScopeAssociation> {
  const { comparison, projectID, integrations, signal } = input
  const reason = planScopeIssue(comparison)
  if (reason) return { status: "unavailable", reason }
  const { identity } = comparison
  if (identity.projectID !== projectID)
    return {
      status: "unavailable",
      reason: "The selected comparison belongs to a different project.",
    }
  const target = await integrations.planTarget(identity.taskID, identity.planID!, signal)
  signal.throwIfAborted()
  if (!target) return { status: "home" }
  if (target.projectID !== projectID)
    return {
      status: "unavailable",
      reason: "The registered target belongs to a different project.",
    }
  if (target.baseRevision !== identity.baseRevision)
    return { status: "unavailable", reason: MISMATCHED_BASE }
  return {
    status: "available",
    target,
    baseRevision: identity.baseRevision!,
    headRevision: identity.headRevision!,
  }
}

function planScopeIssue(comparison: CodeReviewComparison): string | undefined {
  if (comparison.identity.mode !== "plan" || !comparison.identity.planID || !comparison.planContext)
    return "The selected comparison has no plan scope."
  if (
    !comparison.available ||
    !comparison.identity.baseRevision ||
    !comparison.identity.headRevision
  )
    return comparison.unavailableReason ?? "The selected plan range is unavailable."
  return undefined
}
