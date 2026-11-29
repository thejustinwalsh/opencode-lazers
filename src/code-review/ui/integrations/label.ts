import type { CodeReviewIntegration } from "../../integrations/contract.ts"

export function integrationLabel(integration: CodeReviewIntegration) {
  const branch = integration.target?.branch ?? "target unavailable"
  const pull = integration.target?.pullRequest?.number
  const targetRange =
    integration.targetBeforeRevision && integration.targetAfterRevision
      ? `${integration.targetBeforeRevision.slice(0, 7)} → ${integration.targetAfterRevision.slice(0, 7)}`
      : "range unavailable"
  const sourceAttempt = integration.attemptID
    ? `source attempt ${integration.attemptID.slice(0, 8)}`
    : "source attempt unavailable"
  const sourceArtifact = integration.sourceArtifactRevision
    ? `source artifact ${integration.sourceArtifactRevision.slice(0, 7)}`
    : "source artifact unavailable"
  const batch = integration.batch
    ? ` · shared batch (${integration.batch.taskIDs.length} tasks)`
    : ""
  return `${branch}${pull ? ` · PR #${pull}` : ""} · target ${targetRange} · ${sourceAttempt} · ${sourceArtifact}${batch}`
}
