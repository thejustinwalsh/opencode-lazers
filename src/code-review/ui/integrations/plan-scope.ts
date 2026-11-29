import type { CodeReviewComparison } from "../../contract.ts"
import type { CodeReviewIntegrationTarget } from "../../integrations/contract.ts"
import type { ReviewIntegrationsTransport } from "./transport.ts"

export type PlanScopeAssociation =
  | {
      status: "available"
      target: CodeReviewIntegrationTarget
      baseRevision: string
      headRevision: string
    }
  | { status: "unavailable"; reason: string }

const UNAVAILABLE_TARGET = "No native plan target is available."
const MISMATCHED_BASE = "The registered target base differs from this pinned plan comparison."

export function planScopeSummary(
  association: PlanScopeAssociation | undefined,
  loading: boolean,
  error?: string,
): string {
  if (error) return `Plan/PR scope · ${error}`
  if (loading) return "Plan/PR scope · resolving the selected local range…"
  if (!association) return "Plan/PR scope · native target unavailable."
  if (association.status === "unavailable") return `Plan/PR scope · ${association.reason}`
  return [
    `Plan/PR scope · local branch ${association.target.branch}`,
    `local ${association.baseRevision.slice(0, 7)} → ${association.headRevision.slice(0, 7)}`,
    association.target.pullRequest ? undefined : "no PR attached",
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
  const { identity, planContext } = comparison
  const targetRead = await readPlanTarget({
    taskIDs: planContext!.taskIDs,
    projectID,
    integrations,
    signal,
  })
  const target = targetRead.target
  if (!target) return { status: "unavailable", reason: UNAVAILABLE_TARGET }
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

async function readPlanTarget(input: {
  taskIDs: readonly string[]
  projectID: string
  integrations: ReviewIntegrationsTransport
  signal: AbortSignal
}): Promise<{ target?: CodeReviewIntegrationTarget }> {
  for (const taskID of new Set(input.taskIDs)) {
    let cursor: { createdAt: number; integrationID: string } | null = null
    const seen = new Set<string>()
    while (true) {
      const cursorKey = cursor ? `${cursor.createdAt}\u0000${cursor.integrationID}` : ""
      if (seen.has(cursorKey)) throw new Error("Native plan target pagination did not advance.")
      seen.add(cursorKey)
      input.signal.throwIfAborted()
      const page = await input.integrations.list(taskID, cursor, input.signal)
      input.signal.throwIfAborted()
      const target = page.integrations.find(
        (entry) =>
          entry.taskID === taskID &&
          entry.target?.projectID === input.projectID &&
          entry.target.taskIDs.includes(taskID),
      )?.target
      if (target) return { target }
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
  }
  return {}
}
