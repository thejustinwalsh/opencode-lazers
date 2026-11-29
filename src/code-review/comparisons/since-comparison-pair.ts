import { commitIsAncestor } from "./git.ts"
import type { CodeReviewComparison } from "../contract.ts"
import type { CodeReviewBaselineStore } from "../analysis/baselines.ts"
import type { CodeReviewIntegrationStore } from "../integrations/store.ts"

export function requireReviewedComparison(
  baselines: CodeReviewBaselineStore,
  projectID: string,
  taskID: string,
  comparisonID: string,
) {
  const baseline = baselines.get(taskID, comparisonID)
  if (!baseline) throw new Error("Since-review comparison is not a reviewed baseline for this task")
  const comparison = baselines.store.comparison(comparisonID)
  if (
    !comparison ||
    comparison.identity.projectID !== projectID ||
    comparison.identity.taskID !== taskID ||
    JSON.stringify(comparison.identity) !== JSON.stringify(baseline.identity)
  )
    throw new Error("Reviewed baseline source is unavailable in this project")
  return baseline
}

export async function resolveSinceComparisonPair(input: {
  baselines: CodeReviewBaselineStore
  integrations: CodeReviewIntegrationStore
  projectDirectory: string
  projectID: string
  taskID: string
  baseComparisonID: string
  headComparisonID: string
  signal: AbortSignal
}) {
  const { base, head } = reviewedPair(input)
  const { baseRevision, headRevision } = distinctTargetRevisions(base, head)
  await assertPairProgression(input, baseRevision, headRevision)
  input.signal.throwIfAborted()
  return {
    baseRevision,
    headRevision,
    planID: head.identity.planID,
    attemptID: head.identity.attemptID,
  }
}

function reviewedPair(input: Parameters<typeof resolveSinceComparisonPair>[0]) {
  requireReviewedComparison(input.baselines, input.projectID, input.taskID, input.baseComparisonID)
  requireReviewedComparison(input.baselines, input.projectID, input.taskID, input.headComparisonID)
  const base = input.baselines.store.comparison(input.baseComparisonID)
  const head = input.baselines.store.comparison(input.headComparisonID)
  if (!base || !head || !base.available || !head.available) {
    throw new Error("Since-review comparisons must belong to this task and project")
  }
  return { base, head }
}

function distinctTargetRevisions(base: CodeReviewComparison, head: CodeReviewComparison) {
  if (
    base.identity.projectID !== head.identity.projectID ||
    base.identity.taskID !== head.identity.taskID
  )
    throw new Error("Since-review comparisons must belong to this task and project")
  const baseRevision = base.identity.headRevision
  const headRevision = head.identity.headRevision
  if (!baseRevision || !headRevision || baseRevision === headRevision)
    throw new Error("Since-review comparisons need distinct retained target revisions")
  return { baseRevision, headRevision }
}

async function assertPairProgression(
  input: Parameters<typeof resolveSinceComparisonPair>[0],
  baseRevision: string,
  headRevision: string,
) {
  const baseIntegration = input.integrations.integrationForComparison(
    input.taskID,
    input.baseComparisonID,
  )
  const headIntegration = input.integrations.integrationForComparison(
    input.taskID,
    input.headComparisonID,
  )
  if (baseIntegration || headIntegration) {
    if (
      !recordedIntegrationPair(input, baseIntegration, headIntegration, baseRevision, headRevision)
    )
      throw new Error("Since-review comparisons do not follow the same recorded target progression")
    return
  }
  if (!(await commitIsAncestor(input.projectDirectory, baseRevision, headRevision, input.signal)))
    throw new Error("The selected head comparison does not follow its baseline")
}

function recordedIntegrationPair(
  input: Parameters<typeof resolveSinceComparisonPair>[0],
  baseIntegration: ReturnType<CodeReviewIntegrationStore["integrationForComparison"]>,
  headIntegration: ReturnType<CodeReviewIntegrationStore["integrationForComparison"]>,
  baseRevision: string,
  headRevision: string,
) {
  return Boolean(
    baseIntegration &&
    headIntegration &&
    provenTargetPair(input.projectID, baseIntegration, headIntegration) &&
    recordedRevisionsMatch(baseIntegration, headIntegration, baseRevision, headRevision) &&
    input.integrations.recordedProgression(baseIntegration, headIntegration),
  )
}

function provenTargetPair(
  projectID: string,
  base: NonNullable<ReturnType<CodeReviewIntegrationStore["integrationForComparison"]>>,
  head: NonNullable<ReturnType<CodeReviewIntegrationStore["integrationForComparison"]>>,
) {
  return (
    base.lineage === "proven" &&
    head.lineage === "proven" &&
    base.target?.projectID === projectID &&
    base.target.id === head.target?.id &&
    head.target?.projectID === projectID
  )
}

function recordedRevisionsMatch(
  base: NonNullable<ReturnType<CodeReviewIntegrationStore["integrationForComparison"]>>,
  head: NonNullable<ReturnType<CodeReviewIntegrationStore["integrationForComparison"]>>,
  baseRevision: string,
  headRevision: string,
) {
  return base.targetAfterRevision === baseRevision && head.targetAfterRevision === headRevision
}
