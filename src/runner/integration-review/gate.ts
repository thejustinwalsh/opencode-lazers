import { observeReviewSettlement } from "./execution.ts"
import { taskPhase } from "../task-phase.ts"
import type { RunnerHost } from "../host.ts"
import { isDeepStrictEqual } from "node:util"
import type { Database } from "bun:sqlite"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { isAncestorAsync } from "../integration/git.ts"
import type { ManagedTargetIntegration } from "../integration/target.ts"
import type { CommandInput } from "../schema.ts"
import type { PlanRow, RunnerStore } from "../store.ts"
import type { IntegrationReviewParticipant, IntegrationReviewRecord } from "./contract.ts"
import { integrationScope } from "./stage.ts"
import { integrationTaskSources } from "../integration/task-sources.ts"
import {
  acceptedIntegrationSource,
  sameIntegrationSource,
  type AcceptedIntegrationSource,
} from "../integration/accepted-source.ts"
import {
  integrationReviewIn,
  integrationReviewsForScopeIn,
  IntegrationReviewStore,
  reviseReview,
} from "./store.ts"

/** The review a landing may use, proven against Git before the transaction, or why none applies. */
export type ReviewLanding =
  { reviewID: string; version: number; sources: AcceptedIntegrationSource[] } | { problem: string }

type ProvenReviewLanding = Extract<ReviewLanding, { reviewID: string }>

export type LandedReview = { integrationReviewID: string; auditorFinalCommit: string }

async function reviewProblem(
  review: IntegrationReviewRecord,
  directory: string,
  head: string,
  before: string | undefined,
) {
  if (!["reported", "landed"].includes(review.state)) return `it is ${review.state}`
  if (review.problems.length) return review.problems.join("; ")
  if (!review.report || !review.finalCommit) return "it has no report"
  if (review.report.finalCommit !== review.finalCommit)
    return "its report does not match its final commit"
  // A commit this repository no longer has is in no target.
  const contains = (ancestor: string, descendant: string) =>
    isAncestorAsync(directory, ancestor, descendant).catch(() => false)
  if (!(await contains(review.finalCommit, head)))
    return `its final commit ${review.finalCommit} is not on the target; merge it first`
  if (before && !(await contains(review.baselineHead, before)))
    return "the target's recorded history no longer contains the reviewed baseline"
  return undefined
}

/**
 * Unrelated target movement never invalidates a review: what counts is that the reviewed final
 * commit is in the target. The Architect's `integrated` reason is the recorded final judgment.
 */
export async function prepareReviewLanding(input: {
  host: RunnerHost
  store: RunnerStore
  plan: PlanRow
  command: CommandInput
  projectID?: string
  directory: string
  head: string
  before: string | undefined
}): Promise<ReviewLanding> {
  const { store, plan, command } = input
  const { scope, taskID, taskIDs } = integrationScope(
    store,
    plan,
    command.taskID,
    command.batchTaskIDs,
  )
  if (
    command.integrationReviewID &&
    (plan.state !== "cleanup-blocked" || scope !== "plan" || taskID || command.batchTaskIDs)
  )
    return {
      problem: "Explicit Auditor review selection is limited to a cleanup-blocked plan landing",
    }
  const artifact = command.artifact
  const reviews = store.repository
    .read((db) =>
      integrationReviewsForScopeIn(db, store.repository.projectDirectory, {
        planID: plan.id,
        scope,
        taskID,
        targetBranch: command.targetBranch ?? "",
      }),
    )
    .filter(
      (review) =>
        review.artifact === artifact &&
        (!command.integrationReviewID || review.id === command.integrationReviewID),
    )
  let problem: string | undefined
  for (const review of reviews) {
    if (command.integrationReviewID) {
      const targetProblem = reviewTargetProblem(store, review, input.projectID)
      if (targetProblem) {
        problem ??= `Review ${review.id}: ${targetProblem}`
        continue
      }
      if (!isDeepStrictEqual(review.taskIDs.toSorted(), [...taskIDs].toSorted())) {
        problem ??= `Review ${review.id} covers different plan participants`
        continue
      }
    }
    const sources = landingSources(store, review, taskIDs, command, input.projectID)
    const found = await reviewProblem(review, input.directory, input.head, input.before)
    if (
      !found &&
      review.state !== "landed" &&
      store.read((db) => review.taskIDs.some((id) => taskPhase(db, id)?.phase === "settling"))
    ) {
      await observeReviewSettlement(store, input.host, review)
    }
    if (!found) return { reviewID: review.id, version: review.version, sources }
    problem ??= `Review ${review.id}: ${found}`
  }
  return {
    problem:
      problem ?? `No review of this ${scope} candidate is staged for ${command.targetBranch}`,
  }
}

function landingSources(
  store: RunnerStore,
  review: IntegrationReviewRecord,
  taskIDs: readonly string[],
  command: CommandInput,
  projectID?: string,
): AcceptedIntegrationSource[] {
  // Without an explicit selection, the reviewed attempt lands while it still holds the artifact.
  const selected = new Map(
    review.participants.flatMap(({ taskID, attemptID }) =>
      attemptID ? [[taskID, attemptID] as const] : [],
    ),
  )
  for (const choice of command.integrationAttempts ?? [])
    selected.set(choice.taskID, choice.attemptID)
  const sources = integrationTaskSources(store, taskIDs, selected)
  return taskIDs.map((taskID) =>
    acceptedIntegrationSource(store, sources.get(taskID), taskID, selected.get(taskID), projectID),
  )
}

function participantIdentity(
  participants: Pick<
    IntegrationReviewParticipant,
    "taskID" | "attemptID" | "artifact" | "adoptionQualification"
  >[],
) {
  return participants
    .map(({ taskID, attemptID, artifact, adoptionQualification }) => ({
      taskID,
      attemptID,
      artifact,
      ...(adoptionQualification ? { adoptionQualification } : {}),
    }))
    .toSorted((left, right) => left.taskID.localeCompare(right.taskID))
}

function reviewTargetProblem(
  store: RunnerStore,
  review: IntegrationReviewRecord,
  projectID?: string,
): string | undefined {
  const target = new CodeReviewIntegrationTargetStore(store.repository).targetByBranch(
    review.targetBranch,
  )
  if (target && projectID && target.target.projectID !== projectID)
    return "the selected target belongs to another OpenCode project"
  if (review.targetID !== (target?.target.id ?? null))
    return "the review is not bound to the current integration target"
  return undefined
}

function requireSelectedPlanReview(input: {
  store: RunnerStore
  plan: PlanRow
  command: CommandInput
  landing: ProvenReviewLanding
  review: IntegrationReviewRecord
  taskIDs: string[]
  projectID?: string
}): void {
  const { store, plan, command, landing, review, taskIDs, projectID } = input
  if (!command.integrationReviewID) return
  if (
    plan.state !== "cleanup-blocked" ||
    command.taskID ||
    command.batchTaskIDs ||
    landing.reviewID !== command.integrationReviewID ||
    review.scope !== "plan" ||
    review.taskID !== null
  )
    throw new Error("The selected Auditor review no longer matches this plan landing; retry")
  if (!isDeepStrictEqual(review.taskIDs.toSorted(), [...taskIDs].toSorted()))
    throw new Error("The selected Auditor review covers different plan participants")
  const targetProblem = reviewTargetProblem(store, review, projectID)
  if (targetProblem) throw new Error(`The selected Auditor review cannot land: ${targetProblem}`)
}

/** In the landing transaction: the same review, for exactly the attempts that land. */
export function requireIntegrationReviewIn(
  db: Database,
  input: {
    store: RunnerStore
    plan: PlanRow
    command: CommandInput
    landing: ReviewLanding | undefined
    managed?: ManagedTargetIntegration
    projectID?: string
  },
): IntegrationReviewRecord {
  const { store, plan, command, landing } = input
  if (!landing || "problem" in landing)
    throw new Error(
      `No complete Auditor review covers this landing. ${landing?.problem ?? ""} Use lz-integration-review to stage, start or resume it.`,
    )
  const review = integrationReviewIn(db, store.repository.projectDirectory, landing.reviewID)
  if (!review || review.version !== landing.version)
    throw new Error("The Auditor review changed while it was being proven; retry")
  if (
    review.state !== "landed" &&
    review.taskIDs.some((id) => {
      const owner = taskPhase(db, id)
      return owner?.operation_id !== review.id || owner.phase !== "decision"
    })
  )
    throw new Error("Wait for the assigned Auditor turn to settle before landing")
  const { taskIDs } = integrationScope(store, plan, command.taskID, command.batchTaskIDs)
  requireSelectedPlanReview({
    store,
    plan,
    command,
    landing,
    review,
    taskIDs,
    projectID: input.projectID,
  })
  const sources = landingSources(store, review, taskIDs, command, input.projectID)
  if (
    sources.length !== landing.sources.length ||
    sources.some((source, index) => !sameIntegrationSource(source, landing.sources[index]!))
  )
    throw new Error("Accepted task source changed while its Auditor review was being proven; retry")
  const participants = input.managed
    ? input.managed.records.map((record) => record.source)
    : sources
  if (
    !isDeepStrictEqual(participantIdentity(participants), participantIdentity(review.participants))
  )
    throw new Error(
      `Auditor review ${review.id} covered different attempts than this landing; stage the current candidate`,
    )
  return review
}

/** The landing and its review settle together; the landing's other open reviews are superseded. */
export function landIntegrationReviewIn(
  db: Database,
  store: RunnerStore,
  review: IntegrationReviewRecord,
  actor: string,
  reason: string,
): LandedReview {
  const now = Date.now()
  if (review.state !== "landed")
    reviseReview(store, review.id, { actor, event: "landed", now }, () => ({
      state: "landed",
      detail: reason,
    }))
  const reviews = new IntegrationReviewStore(store.repository)
  const others =
    review.scope === "plan"
      ? reviews.forPlan(review.planID, -1)
      : integrationReviewsForScopeIn(db, store.repository.projectDirectory, review)
  for (const other of others)
    if (["staged", "running", "reported", "stopped", "rejected"].includes(other.state))
      reviseReview(store, other.id, { actor, event: "superseded", now }, () => ({
        state: "superseded",
        detail: `Review ${review.id} landed`,
      }))
  return { integrationReviewID: review.id, auditorFinalCommit: review.finalCommit! }
}
