import type { TaskRepository } from "../../storage.ts"
import { CodeReviewIntegrationSchema } from "./contract.ts"
import type { CodeReviewIntegration } from "./contract.ts"

type IntegrationRow = { integration_json: string }

/** Prove an unambiguous chain from exact integration ranges recorded for one target. */
export function recordedIntegrationProgression(
  repository: TaskRepository,
  from: CodeReviewIntegration,
  to: CodeReviewIntegration,
): boolean {
  if (!validEndpoints(from, to)) return false
  const rows = readProgressionRows(repository, from, to)
  if (rows.length > 1_000) return false
  const graph = recordedTransitions(rows, from, to)
  return Boolean(
    graph && uniquePathExists(graph, from.targetAfterRevision!, to.targetAfterRevision!),
  )
}

function validEndpoints(from: CodeReviewIntegration, to: CodeReviewIntegration) {
  return Boolean(
    from.target &&
    to.target &&
    from.target.id === to.target.id &&
    from.lineage === "proven" &&
    to.lineage === "proven" &&
    from.targetAfterRevision &&
    to.targetBeforeRevision &&
    to.targetAfterRevision &&
    compareIntegration(from, to) < 0,
  )
}

function readProgressionRows(
  repository: TaskRepository,
  from: CodeReviewIntegration,
  to: CodeReviewIntegration,
) {
  return repository.read((db) =>
    db
      .query<
        IntegrationRow,
        [string, string, number, number, string, number, number, string, number]
      >(
        `SELECT integration_json FROM code_review_integrations
         WHERE project_directory=? AND target_id=?
           AND (created_at>? OR (created_at=? AND integration_id>?))
           AND (created_at<? OR (created_at=? AND integration_id<=?))
         ORDER BY created_at,integration_id LIMIT ?`,
      )
      .all(
        repository.projectDirectory,
        from.target!.id,
        from.createdAt,
        from.createdAt,
        from.id,
        to.createdAt,
        to.createdAt,
        to.id,
        1_001,
      ),
  )
}

function recordedTransitions(
  rows: readonly IntegrationRow[],
  from: CodeReviewIntegration,
  to: CodeReviewIntegration,
) {
  const transitions = new Map<string, Set<string>>()
  let headTransitionRecorded = false
  for (const row of rows) {
    const integration = CodeReviewIntegrationSchema.parse(JSON.parse(row.integration_json))
    if (!matchesTarget(integration, from)) return undefined
    if (!hasProvenRange(integration)) continue
    addTransition(transitions, integration.targetBeforeRevision!, integration.targetAfterRevision!)
    if (isHeadTransition(integration, to)) headTransitionRecorded = true
  }
  return headTransitionRecorded ? transitions : undefined
}

function matchesTarget(integration: CodeReviewIntegration, from: CodeReviewIntegration) {
  const actual = integration.target
  const expected = from.target
  return Boolean(
    actual && expected && actual.id === expected.id && actual.projectID === expected.projectID,
  )
}

function hasProvenRange(integration: CodeReviewIntegration) {
  return (
    integration.lineage === "proven" &&
    Boolean(integration.targetBeforeRevision) &&
    Boolean(integration.targetAfterRevision)
  )
}

function addTransition(transitions: Map<string, Set<string>>, before: string, after: string) {
  const alternatives = transitions.get(before) ?? new Set<string>()
  alternatives.add(after)
  transitions.set(before, alternatives)
}

function isHeadTransition(integration: CodeReviewIntegration, to: CodeReviewIntegration) {
  return (
    integration.id === to.id &&
    integration.targetBeforeRevision === to.targetBeforeRevision &&
    integration.targetAfterRevision === to.targetAfterRevision
  )
}

function uniquePathExists(transitions: Map<string, Set<string>>, start: string, target: string) {
  const visited = new Set([start])
  let revision = start
  while (revision !== target) {
    const next = transitions.get(revision)
    if (!next || next.size !== 1) return false
    revision = next.values().next().value!
    if (visited.has(revision)) return false
    visited.add(revision)
  }
  return true
}

function compareIntegration(left: CodeReviewIntegration, right: CodeReviewIntegration): number {
  return left.createdAt - right.createdAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
}
