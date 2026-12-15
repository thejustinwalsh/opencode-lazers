import { observeReviewSettlement } from "./execution.ts"
import { taskPhase } from "../task-phase.ts"
import type { RunnerHost } from "../host.ts"
import { isDeepStrictEqual } from "node:util"
import type { Database } from "bun:sqlite"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { isAncestorAsync } from "../integration/git.ts"
import type { ManagedTargetIntegration } from "../integration/target.ts"
import type { MergedDeliveryEvidence } from "../integration/merged-delivery.ts"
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
  integrationReviewsForTaskIn,
  IntegrationReviewStore,
  reviseReview,
} from "./store.ts"

/** The review a landing may use, proven against Git before the transaction, or why none applies. */
export type ReviewLanding =
  | {
      reviewID: string
      version: number
      sources: AcceptedIntegrationSource[]
      publicationTarget?: { id: string; observedHead: string }
    }
  | { problem: string }

type ProvenReviewLanding = Extract<ReviewLanding, { reviewID: string }>

export type LandedReview = { integrationReviewID: string; auditorFinalCommit: string }
export type MergedCloseoutReview = {
  reviewID: string
  version: number
  finalCommit: string
}

export type MergedCloseoutReviewInput = {
  store: RunnerStore
  plan: PlanRow
  command: CommandInput
  targetBranch: string
  delivery: MergedDeliveryEvidence
}

type MergedCloseoutReviewPreflight = MergedCloseoutReviewInput & {
  directory: string
  targetHead: string
}

const activeAuditorPhases = new Set([
  "auditAssigned",
  "audit",
  "settling",
  "auditWaiting",
  "retiring",
])

function reviewedContributionIsWholePlan(delivery: MergedDeliveryEvidence) {
  const [member] = delivery.acceptedArtifacts
  return (
    delivery.scope === "plan" &&
    delivery.acceptedArtifacts.length === 1 &&
    member !== undefined &&
    member.taskID !== delivery.taskID &&
    member.artifact === delivery.planArtifact
  )
}

function closeoutReviewCovers(
  review: IntegrationReviewRecord,
  input: MergedCloseoutReviewInput,
): boolean {
  const { delivery, plan, store } = input
  if (review.targetBranch !== input.targetBranch) return false
  if (review.targetID !== null && review.targetID !== delivery.targetID) return false
  if (
    delivery.scope === "plan" &&
    review.scope === "task" &&
    (!reviewedContributionIsWholePlan(delivery) || review.state !== "landed")
  )
    return false
  if (delivery.scope === "plan" && review.scope === "plan") {
    const acceptedTasks = integrationScope(store, plan, undefined, undefined).taskIDs.toSorted()
    const artifacts = new Map(
      delivery.acceptedArtifacts.map(({ taskID, artifact }) => [taskID, artifact]),
    )
    return (
      review.scope === "plan" &&
      review.planID === plan.id &&
      review.taskID === null &&
      review.artifact === delivery.planArtifact &&
      isDeepStrictEqual(review.taskIDs.toSorted(), acceptedTasks) &&
      review.participants.length === acceptedTasks.length &&
      acceptedTasks.every((taskID) =>
        review.participants.some(
          (participant) =>
            participant.taskID === taskID && participant.artifact === artifacts.get(taskID),
        ),
      )
    )
  }
  return (
    review.scope === "task" &&
    delivery.acceptedArtifacts.every(({ taskID, artifact }) =>
      review.participants.some(
        (participant) => participant.taskID === taskID && participant.artifact === artifact,
      ),
    )
  )
}

function completedCloseoutReview(review: IntegrationReviewRecord): boolean {
  const completed =
    review.completion === null ||
    review.completion === undefined ||
    review.completion.routeState === "passed"
  return (
    (review.state === "landed" || review.state === "reported") &&
    completed &&
    review.problems.length === 0 &&
    Boolean(review.finalCommit) &&
    review.report?.finalCommit === review.finalCommit
  )
}

function closeoutReviewCandidates(
  store: RunnerStore,
  input: MergedCloseoutReviewInput,
): IntegrationReviewRecord[] {
  const { delivery, plan } = input
  if (delivery.scope === "plan" && !reviewedContributionIsWholePlan(delivery))
    return new IntegrationReviewStore(store.repository)
      .forPlan(plan.id, 100)
      .filter(
        (review) =>
          review.scope === "plan" &&
          review.taskID === null &&
          review.targetBranch === input.targetBranch,
      )
  const reviews = new Map<string, IntegrationReviewRecord>()
  store.repository.read((db) => {
    for (const { taskID } of delivery.acceptedArtifacts)
      for (const review of integrationReviewsForTaskIn(
        db,
        store.repository.projectDirectory,
        taskID,
        100,
      ))
        reviews.set(review.id, review)
  })
  return [...reviews.values()]
}

function assertCloseoutReviewSettled(db: Database, review: IntegrationReviewRecord): void {
  const busyTask = review.taskIDs.find((taskID) =>
    activeAuditorPhases.has(taskPhase(db, taskID)?.phase ?? ""),
  )
  if (busyTask)
    throw new Error(
      `Auditor work for task ${busyTask} is still active; wait for its settlement before merged closeout`,
    )
}

function matchingCloseoutReviewIn(
  db: Database,
  input: MergedCloseoutReviewInput,
  selected: MergedCloseoutReview,
): IntegrationReviewRecord {
  const review = integrationReviewIn(db, input.store.repository.projectDirectory, selected.reviewID)
  if (
    !review ||
    review.version !== selected.version ||
    review.finalCommit !== selected.finalCommit ||
    !closeoutReviewCovers(review, input) ||
    !completedCloseoutReview(review)
  )
    throw new Error("The completed Auditor review changed before merged closeout")
  assertCloseoutReviewSettled(db, review)
  return review
}

/** Read-only Auditor evidence for administrative closeout after PR Delivery verified the merge. */
export async function prepareMergedCloseoutReview(
  input: MergedCloseoutReviewPreflight,
): Promise<MergedCloseoutReview> {
  const { store, delivery, directory, targetHead, targetBranch, command, plan } = input
  if (
    command.integrationReviewID &&
    (plan.state !== "cleanup-blocked" || delivery.scope !== "plan")
  )
    throw new Error(
      "Explicit Auditor review selection is limited to a cleanup-blocked plan landing",
    )
  const candidates = closeoutReviewCandidates(store, input)
    .filter((review) => closeoutReviewCovers(review, input))
    .filter((review) => !command.integrationReviewID || review.id === command.integrationReviewID)
    .toSorted((left, right) => right.updatedAt - left.updatedAt || right.id.localeCompare(left.id))
  const active = candidates.find((review) => review.state === "running")
  if (active)
    throw new Error(
      "An Auditor review covering this accepted work is still active; wait for settlement",
    )
  const review = candidates.find(completedCloseoutReview)
  if (!review || !review.finalCommit)
    throw new Error("A completed Auditor review covering this merged delivery was not found")
  const target = new CodeReviewIntegrationTargetStore(store.repository).targetByBranch(targetBranch)
  if (!target || target.target.id !== delivery.targetID)
    throw new Error("The merged delivery no longer matches its current integration target")
  store.repository.read((db) => assertCloseoutReviewSettled(db, review))
  const finalCommitOnTarget = await isAncestorAsync(
    directory,
    review.finalCommit,
    targetHead,
  ).catch(() => false)
  // Preflight bound the reviewed PR head to this merge. A squash need not
  // retain the Auditor's SHA, but the final commit must still be on the target.
  const finalCommitInLanding =
    targetHead === delivery.reviewedCommit ||
    (await isAncestorAsync(directory, review.finalCommit, delivery.mergeCommit).catch(() => false))
  if (!finalCommitOnTarget || !finalCommitInLanding)
    throw new Error("The completed Auditor review is not contained in the verified PR merge")
  return { reviewID: review.id, version: review.version, finalCommit: review.finalCommit }
}

/** Recheck the read-only review binding inside the integration transaction without landing it. */
export function requireMergedCloseoutReviewIn(
  db: Database,
  input: MergedCloseoutReviewInput,
  selected: MergedCloseoutReview,
): IntegrationReviewRecord {
  return matchingCloseoutReviewIn(db, input, selected)
}

async function reviewProblem(
  review: IntegrationReviewRecord,
  directory: string,
  head: string,
  before: string | undefined,
  publicationHead?: string,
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
  if (publicationHead && !(await contains(publicationHead, review.finalCommit)))
    return "its final commit does not contain the current publication target head"
  return undefined
}

/**
 * The reviewed final commit must be on the target. Publication also has to preserve the
 * history of the recorded target because it publishes the Auditor's exact commit.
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
  publicationTarget?: ProvenReviewLanding["publicationTarget"]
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
    const found = await reviewProblem(
      review,
      input.directory,
      input.head,
      input.before,
      input.publicationTarget?.observedHead,
    )
    if (
      !found &&
      review.state !== "landed" &&
      store.read((db) => review.taskIDs.some((id) => taskPhase(db, id)?.phase === "settling"))
    ) {
      await observeReviewSettlement(store, input.host, review)
    }
    if (!found)
      return {
        reviewID: review.id,
        version: review.version,
        sources,
        ...(input.publicationTarget ? { publicationTarget: input.publicationTarget } : {}),
      }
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
