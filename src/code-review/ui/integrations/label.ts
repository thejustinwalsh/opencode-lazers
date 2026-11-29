import type { CodeReviewIntegration } from "../../integrations/contract.ts"

export function integrationLabel(integration: CodeReviewIntegration) {
  const id = integration.id.slice(0, 8)
  const range =
    integration.targetBeforeRevision && integration.targetAfterRevision
      ? ` · ${integration.targetBeforeRevision.slice(0, 7)} → ${integration.targetAfterRevision.slice(0, 7)}`
      : ""
  const pull = integration.target?.pullRequest?.number
  const branch = integration.target?.branch
  const suffix = `${pull ? ` · PR #${pull}` : ""}${range} · ${id}`
  const prefix = branch ? `Landed · ${branch}` : "Landed"
  return `${Array.from(prefix)
    .slice(0, Math.max(0, 64 - Array.from(suffix).length))
    .join("")}${suffix}`
}
