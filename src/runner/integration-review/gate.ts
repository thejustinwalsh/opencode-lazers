import type { Database } from "bun:sqlite"
import { isAncestorAsync } from "../integration/git.ts"
import type { ManagedTargetIntegration } from "../integration/target.ts"
import type { CommandInput } from "../schema.ts"
import type { PlanRow, RunnerStore } from "../store.ts"
import type { IntegrationReviewParticipant, IntegrationReviewRecord } from "./contract.ts"
import { integrationParticipants, integrationScope } from "./stage.ts"
import {
  integrationReviewIn,
  integrationReviewsForScopeIn,
  IntegrationReviewStore,
  reviseReview,
} from "./store.ts"

/** The review a landing may use, proven against Git before the transaction, or why none applies. */
export type ReviewLanding = { reviewID: string; version: number } | { problem: string }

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
  store: RunnerStore
  plan: PlanRow
  command: CommandInput
  directory: string
  head: string
  before: string | undefined
}): Promise<ReviewLanding> {
  const { store, plan, command } = input
  const { scope, taskID } = integrationScope(store, plan, command.taskID, command.batchTaskIDs)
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
    .filter((review) => review.artifact === artifact)
  let problem: string | undefined
  for (const review of reviews) {
    const found = await reviewProblem(review, input.directory, input.head, input.before)
    if (!found) return { reviewID: review.id, version: review.version }
    problem ??= `Review ${review.id}: ${found}`
  }
  return {
    problem:
      problem ?? `No review of this ${scope} candidate is staged for ${command.targetBranch}`,
  }
}

function landingParticipants(
  store: RunnerStore,
  review: IntegrationReviewRecord,
  taskIDs: readonly string[],
  command: CommandInput,
  managed: ManagedTargetIntegration | undefined,
): Pick<IntegrationReviewParticipant, "taskID" | "attemptID" | "artifact">[] {
  if (managed)
    return managed.records.map((record) => ({
      taskID: record.taskID,
      attemptID: record.attempt.id,
      artifact: record.artifact,
    }))
  // Without an explicit selection, the reviewed attempt lands while it still holds the artifact.
  const selected = new Map(
    review.participants.flatMap(({ taskID, attemptID }) =>
      attemptID ? [[taskID, attemptID] as const] : [],
    ),
  )
  for (const choice of command.integrationAttempts ?? [])
    selected.set(choice.taskID, choice.attemptID)
  return integrationParticipants(store, taskIDs, selected)
}

const identity = (participants: ReturnType<typeof landingParticipants>) =>
  participants
    .map(({ taskID, attemptID, artifact }) => `${taskID} ${attemptID} ${artifact}`)
    .toSorted()
    .join("\n")

/** In the landing transaction: the same review, for exactly the attempts that land. */
export function requireIntegrationReviewIn(
  db: Database,
  input: {
    store: RunnerStore
    plan: PlanRow
    command: CommandInput
    landing: ReviewLanding | undefined
    managed?: ManagedTargetIntegration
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
  const { taskIDs } = integrationScope(store, plan, command.taskID, command.batchTaskIDs)
  if (
    identity(landingParticipants(store, review, taskIDs, command, input.managed)) !==
    identity(review.participants)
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
