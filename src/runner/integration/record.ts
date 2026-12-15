import type { Database } from "bun:sqlite"
import { CodeReviewStore } from "../../code-review/comparisons/store.ts"
import {
  CodeReviewIntegrationSchema,
  type CodeReviewIntegrationTarget,
} from "../../code-review/integrations/contract.ts"
import { CodeReviewIntegrationStore } from "../../code-review/integrations/store.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import type { ManagedTargetIntegration, ManagedIntegrationRecord } from "./target.ts"
import { requireIntegration, type IntegrationProof } from "../integration-proof.ts"
import { PlanInput, type CommandInput } from "../schema.ts"
import { enqueuePublicationIn } from "../publication/store.ts"
import { landedParentCommitIn, validStackTargets } from "./reviewed-parent.ts"
import type { PlanRow, RunnerStore } from "../store.ts"
import { integrationTaskSources } from "./task-sources.ts"
import { acceptedIntegrationSource, sameIntegrationSource } from "./accepted-source.ts"
import type { IntegrationReviewRecord } from "../integration-review/contract.ts"
import {
  landIntegrationReviewIn,
  requireMergedCloseoutReviewIn,
  requireIntegrationReviewIn,
  type MergedCloseoutReview,
  type MergedCloseoutReviewInput,
  type LandedReview,
  type ReviewLanding,
} from "../integration-review/gate.ts"
import {
  sameMergedDeliveryEvidence,
  taskDeliveryLandingsIn,
  verifiedMergedPlanDeliveryIn,
  verifiedMergedTaskDeliveryIn,
  type MergedDeliveryEvidence,
} from "./merged-delivery.ts"
import { reviseReview } from "../integration-review/store.ts"
import { readPrDeliveryIn } from "../pr-delivery/store.ts"

type IntegrationInput = {
  store: RunnerStore
  db: Database
  plan: PlanRow
  command: CommandInput
  caller: string
  currentBranch: string
  currentHead: string
  targetHead: string
  proof?: IntegrationProof
  managed?: ManagedTargetIntegration
  projectID?: string
  review?: ReviewLanding
  mergedDelivery?: MergedDeliveryEvidence
  mergedCloseoutReview?: MergedCloseoutReview
  now?: () => number
}

function adoptionQualifications(landing: ReviewLanding | undefined) {
  if (!landing || "problem" in landing) return []
  return landing.sources.flatMap((source) =>
    source.adoptionQualification
      ? [{ taskID: source.taskID, ...source.adoptionQualification }]
      : [],
  )
}

function mergedCloseoutReviewInput(
  input: IntegrationInput,
  delivery: MergedDeliveryEvidence,
): MergedCloseoutReviewInput {
  if (!input.command.targetBranch)
    throw new Error("Merged closeout requires its recorded target branch")
  return {
    store: input.store,
    plan: input.plan,
    command: input.command,
    targetBranch: input.command.targetBranch,
    delivery,
  }
}

function enqueueTargetPublication(
  input: IntegrationInput,
  target: CodeReviewIntegrationTarget,
  reviewedCommit: string,
): void {
  if (!target.remote && !target.repository) return
  if (!target.remote || !target.repository)
    throw new Error(
      "An enrolled integration target must include both its Git remote and repository",
    )
  const landingTaskID = target.landingTaskID
  if (!landingTaskID || !target.taskIDs.includes(landingTaskID))
    throw new Error(
      "An enrolled integration target must name one of its tasks as the landing owner",
    )
  enqueuePublicationIn(
    input.db,
    {
      projectDirectory: input.store.repository.projectDirectory,
      taskID: landingTaskID,
      targetID: target.id,
      reviewedCommit,
      remote: target.remote,
      repository: target.repository,
      headBranch: target.branch,
      baseBranch: target.baseBranch,
    },
    input.now?.() ?? Date.now(),
  )
}

/**
 * The change must be contained in the reviewed branch, proven before the
 * transaction by `proveIntegration` (ancestry, change-id note, patch-id or
 * tree), so a rewritten history still proves. Never a bare SHA ancestry check.
 */
function reviewedBranchHead(
  currentBranch: string,
  currentHead: string,
  branch: string,
  artifact: string,
  proof: IntegrationProof | undefined,
) {
  if (currentBranch !== branch)
    throw new Error("The current checkout is not the reviewed target branch")
  const head = requireIntegration(proof, artifact, "The accepted artifact", `branch ${branch}`)
  if (currentHead !== head)
    throw new Error("The target head changed after its integration proof; inspect and retry")
  return head
}

function acceptedTaskForIntegration(
  store: RunnerStore,
  plan: PlanRow,
  command: CommandInput,
): { node: { task_id: string; artifact: string }; branch: string; reason: string } {
  const node = command.taskID
    ? store.nodes(plan.id).find((item) => item.task_id === command.taskID)
    : undefined
  if (node?.state !== "accepted" || !node.artifact)
    throw new Error("Only an accepted task result can be recorded as integrated")
  if (command.artifact !== node.artifact || !command.targetBranch || !command.reason)
    throw new Error("Record the accepted task artifact, reviewed targetBranch and reason")
  return {
    node: { task_id: node.task_id, artifact: node.artifact },
    branch: command.targetBranch,
    reason: command.reason,
  }
}

function legacyTaskIntegration(
  input: IntegrationInput,
  node: { task_id: string; artifact: string },
  branch: string,
  reason: string,
  head: string,
  review: LandedReview,
  adoptionQualification: ManagedIntegrationRecord["source"]["adoptionQualification"],
) {
  input.store.record(input.plan.id, node.task_id, "TASK_INTEGRATION_RECORDED", {
    artifact: node.artifact,
    branch,
    head,
    reason,
    ...(adoptionQualification ? { adoptionQualification } : {}),
    ...review,
  })
  input.db.query("UPDATE runner_plans SET version=version+1 WHERE id=?").run(input.plan.id)
  return { status: "task-integration-recorded", version: input.plan.version + 1, head }
}

function recordManagedIntegrationEvent(
  input: IntegrationInput,
  comparisons: CodeReviewStore,
  integrationStore: CodeReviewIntegrationStore,
  target: CodeReviewIntegrationTarget,
  managed: ManagedTargetIntegration,
  record: ManagedIntegrationRecord,
  branch: string,
  reason: string,
  head: string,
  review: LandedReview,
): void {
  const integration = CodeReviewIntegrationSchema.parse({
    id: record.id,
    target,
    taskID: record.taskID,
    planID: record.source.planID,
    attemptID: record.source.attemptID,
    sourceBaseRevision: record.source.baseCommit,
    sourceArtifactRevision: record.artifact,
    sourceWorkspaceID: record.source.workspace,
    ...(record.source.qualification ? { retainedQualification: record.source.qualification } : {}),
    targetBeforeRevision: managed.targetBeforeRevision,
    targetAfterRevision: managed.targetAfterRevision,
    landedCommits: managed.landedCommits,
    proofID: record.proofID,
    lineage: "proven",
    batch: managed.batch,
    createdAt: managed.createdAt,
  })
  comparisons.persistIn(
    input.db,
    record.comparison.comparison,
    record.comparison.files,
    record.comparison.blobs,
  )
  integrationStore.recordIntegrationIn(
    input.db,
    integration,
    record.comparison.comparison.identity.comparisonID,
  )
  if (target.landingTaskID === record.taskID)
    enqueueTargetPublication(input, target, review.auditorFinalCommit)
  input.store.record(record.source.planID, record.taskID, "TASK_INTEGRATION_RECORDED", {
    artifact: record.artifact,
    branch,
    head,
    reason,
    integrationID: record.id,
    attemptID: record.source.attemptID,
    ...(record.source.qualification ? { retainedQualification: record.source.qualification } : {}),
    ...(record.source.adoptionQualification
      ? { adoptionQualification: record.source.adoptionQualification }
      : {}),
    targetID: target.id,
    targetBeforeRevision: managed.targetBeforeRevision,
    targetAfterRevision: managed.targetAfterRevision,
    landedCommits: managed.landedCommits,
    batch: managed.batch,
    proofID: record.proofID,
    ...review,
  })
}

function assertManagedSourcesCurrent(input: IntegrationInput, managed: ManagedTargetIntegration) {
  const selected = new Map(
    (input.command.integrationAttempts ?? []).map(({ taskID, attemptID }) => [taskID, attemptID]),
  )
  const sources = integrationTaskSources(
    input.store,
    managed.records.map((record) => record.taskID),
    selected,
  )
  for (const record of managed.records) {
    const current = acceptedIntegrationSource(
      input.store,
      sources.get(record.taskID),
      record.taskID,
      selected.get(record.taskID),
      input.projectID,
    )
    if (!sameIntegrationSource(record.source, current))
      throw new Error(
        `Accepted task source changed or became ambiguous before integration was recorded: ${record.taskID}`,
      )
  }
}

function assertManagedIntegrationRange(
  input: IntegrationInput,
  head: string,
  managed: ManagedTargetIntegration,
): void {
  if (managed.targetAfterRevision !== head || input.targetHead !== head || !input.projectID)
    throw new Error("The managed integration target changed before its receipt was recorded")
  const primary = managed.records.find((record) => record.taskID === input.command.taskID)
  if (!primary || primary.artifact !== input.command.artifact)
    throw new Error("The primary task does not match the prepared integration range")
  assertManagedSourcesCurrent(input, managed)
}

function advanceManagedTarget(
  input: IntegrationInput,
  branch: string,
  managed: ManagedTargetIntegration,
): CodeReviewIntegrationTarget {
  const targetStore = new CodeReviewIntegrationTargetStore(input.store.repository)
  const currentTarget = targetStore.targetIn(input.db, managed.target.id)
  if (
    !currentTarget ||
    currentTarget.target.projectID !== input.projectID ||
    currentTarget.target.branch !== branch ||
    managed.records.some((record) => !currentTarget.target.taskIDs.includes(record.taskID))
  )
    throw new Error("Integration target changed before its receipt was recorded")
  const target = targetStore.advanceObservedHeadIn(
    input.db,
    currentTarget.target.id,
    managed.targetBeforeRevision,
    managed.targetAfterRevision,
    managed.createdAt,
  )
  return target
}

function persistManagedIntegrationRecords(
  input: IntegrationInput,
  target: CodeReviewIntegrationTarget,
  managed: ManagedTargetIntegration,
  branch: string,
  reason: string,
  head: string,
  review: LandedReview,
): void {
  const comparisons = new CodeReviewStore(input.store.repository)
  const integrationStore = new CodeReviewIntegrationStore(input.store.repository)
  for (const record of managed.records)
    recordManagedIntegrationEvent(
      input,
      comparisons,
      integrationStore,
      target,
      managed,
      record,
      branch,
      reason,
      head,
      review,
    )
}

function recordManagedTaskIntegration(
  input: IntegrationInput,
  branch: string,
  reason: string,
  head: string,
  managed: ManagedTargetIntegration,
  review: LandedReview,
): {
  status: string
  version: number
  head: string
  targetID: string
  integrationIDs: string[]
} & LandedReview {
  assertManagedIntegrationRange(input, head, managed)
  if (input.projectID && (managed.target.remote || managed.target.repository)) {
    const taskLanding = {
      projectID: input.projectID,
      targetID: managed.target.id,
      targetBranch: branch,
      acceptedArtifacts: managed.records.map((record) => ({
        planID: record.source.planID,
        taskID: record.taskID,
        artifact: record.artifact,
      })),
    }
    const delivery = readPrDeliveryIn(
      input.db,
      input.store.repository.projectDirectory,
      managed.target.id,
    )
    const currentMergedDelivery = verifiedMergedTaskDeliveryIn(input.db, input.store, taskLanding)
    if (delivery?.state === "merged" || currentMergedDelivery) {
      throw new Error("The verified merged PR delivery changed before integration was recorded")
    }
  }
  const target = advanceManagedTarget(input, branch, managed)
  persistManagedIntegrationRecords(input, target, managed, branch, reason, head, review)
  const planIDs = new Set(managed.records.map((record) => record.source.planID))
  for (const planID of planIDs)
    input.db
      .query("UPDATE runner_plans SET version=version+1 WHERE id=? AND project_directory=?")
      .run(planID, input.store.repository.projectDirectory)
  return {
    status: "task-integration-recorded",
    version: input.plan.version + 1,
    head,
    targetID: target.id,
    integrationIDs: managed.records.map((record) => record.id),
    ...review,
  }
}

function landMergedCloseoutReview(input: IntegrationInput, delivery: MergedDeliveryEvidence) {
  if (!input.mergedCloseoutReview)
    throw new Error("Merged closeout requires its completed Auditor review")
  const review = requireMergedCloseoutReviewIn(
    input.db,
    mergedCloseoutReviewInput(input, delivery),
    input.mergedCloseoutReview,
  )
  if (review.state === "reported")
    reviseReview(
      input.store,
      review.id,
      { actor: input.caller, event: "landed", now: Date.now() },
      () => ({ state: "landed", detail: input.command.reason }),
    )
  return review
}

function recordMergedTaskCloseout(
  input: IntegrationInput,
  node: { task_id: string; artifact: string },
  branch: string,
  reason: string,
): {
  status: string
  version: number
  head: string
  targetID: string
} {
  const { command, db, plan, store } = input
  const head = requireIntegration(
    input.proof,
    node.artifact,
    "The accepted artifact",
    `branch ${branch}`,
  )
  const target = new CodeReviewIntegrationTargetStore(store.repository).targetByBranch(branch)
  if (
    !input.projectID ||
    !target ||
    target.target.projectID !== input.projectID ||
    !target.target.taskIDs.includes(node.task_id) ||
    !target.target.remote ||
    !target.target.repository ||
    !input.mergedDelivery ||
    input.targetHead !== head ||
    command.expectedTargetHead !== head
  )
    throw new Error("The verified merged PR target changed before integration was recorded")
  const landing = {
    projectID: input.projectID,
    targetID: target.target.id,
    targetBranch: branch,
    acceptedArtifacts: [{ planID: plan.id, taskID: node.task_id, artifact: node.artifact }],
  }
  const currentDelivery = verifiedMergedTaskDeliveryIn(db, store, landing)
  if (!currentDelivery || !sameMergedDeliveryEvidence(input.mergedDelivery, currentDelivery))
    throw new Error("The verified merged PR delivery changed before integration was recorded")
  const closeoutReview = landMergedCloseoutReview(input, currentDelivery)
  const previous = store.latestTransition<Record<string, unknown>>(
    plan.id,
    node.task_id,
    "TASK_INTEGRATION_RECORDED",
  )
  if (
    previous &&
    previous.artifact === node.artifact &&
    previous.branch === branch &&
    previous.targetID === target.target.id &&
    previous.mergedDelivery
  )
    return {
      status: "task-integration-recorded",
      version: plan.version,
      head,
      targetID: target.target.id,
    }
  store.record(plan.id, node.task_id, "TASK_INTEGRATION_RECORDED", {
    artifact: node.artifact,
    branch,
    head,
    reason,
    targetID: target.target.id,
    mergedDelivery: currentDelivery,
    mergedCloseoutReview: {
      reviewID: closeoutReview.id,
      finalCommit: closeoutReview.finalCommit,
    },
  })
  db.query("UPDATE runner_plans SET version=version+1 WHERE id=?").run(plan.id)
  return {
    status: "task-integration-recorded",
    version: plan.version + 1,
    head,
    targetID: target.target.id,
  }
}

/** The Architect's `integrated` reason is the review's final judgment, recorded with the landing. */
function landReview(input: IntegrationInput, reason: string): LandedReview {
  const { db, store, plan, command } = input
  const review = requireIntegrationReviewIn(db, {
    store,
    plan,
    command,
    landing: input.review,
    projectID: input.projectID,
    ...(input.managed ? { managed: input.managed } : {}),
  })
  return landIntegrationReviewIn(db, store, review, input.caller, reason)
}

/** Recording the same landing again (a cleanup retry) keeps its review; one is never synthesized. */
function recordedPlanLanding({
  store,
  plan,
  command,
}: IntegrationInput): Partial<LandedReview> | undefined {
  if (plan.state !== "cleanup-blocked") return undefined
  const recorded = store.latestTransition<Partial<LandedReview> & Record<string, unknown>>(
    plan.id,
    null,
    "INTEGRATION_RECORDED",
  )
  if (recorded?.artifact !== plan.artifact || recorded?.branch !== command.targetBranch)
    return undefined
  const { integrationReviewID, auditorFinalCommit } = recorded ?? {}
  return typeof integrationReviewID === "string" && typeof auditorFinalCommit === "string"
    ? { integrationReviewID, auditorFinalCommit }
    : {}
}

function recordTaskIntegration(input: IntegrationInput) {
  const { node, branch, reason } = acceptedTaskForIntegration(
    input.store,
    input.plan,
    input.command,
  )
  if (input.mergedDelivery) return recordMergedTaskCloseout(input, node, branch, reason)
  const { managed } = input
  const head = managed
    ? requireIntegration(input.proof, node.artifact, "The accepted artifact", `branch ${branch}`)
    : reviewedBranchHead(input.currentBranch, input.currentHead, branch, node.artifact, input.proof)
  const review = landReview(input, reason)
  if (managed) return recordManagedTaskIntegration(input, branch, reason, head, managed, review)
  const landing = input.review
  const adoptionQualification =
    landing && !("problem" in landing)
      ? landing.sources.find((source) => source.taskID === node.task_id)?.adoptionQualification
      : undefined
  return legacyTaskIntegration(input, node, branch, reason, head, review, adoptionQualification)
}

function planIntegrationHead(
  input: IntegrationInput,
  target: ReturnType<CodeReviewIntegrationTargetStore["targetByBranch"]>,
): { head: string; target?: CodeReviewIntegrationTarget } {
  const { command, plan, proof } = input
  if (!plan.artifact || !command.targetBranch)
    throw new Error("Record the accepted artifact, reviewed targetBranch and reason")
  if (target) {
    const head = requireIntegration(
      proof,
      plan.artifact,
      "The accepted artifact",
      `branch ${command.targetBranch}`,
    )
    if (
      target.target.projectID !== input.projectID ||
      input.targetHead !== head ||
      !command.expectedTargetHead ||
      command.expectedTargetHead !== head
    )
      throw new Error("The target head changed after its integration proof; inspect and retry")
    return { head, target: target.target }
  }
  return {
    head: reviewedBranchHead(
      input.currentBranch,
      input.currentHead,
      command.targetBranch,
      plan.artifact,
      proof,
    ),
  }
}

function assertPlanIntegrable(input: IntegrationInput): void {
  const { plan, command } = input
  if (!["accepted", "cleanup-blocked"].includes(plan.state) || !plan.artifact)
    throw new Error("Only an accepted result can be integrated")
  if (command.artifact !== plan.artifact || !command.targetBranch || !command.reason)
    throw new Error("Record the accepted artifact, reviewed targetBranch and reason")
}

function registeredTarget(input: IntegrationInput) {
  if (!input.projectID) return undefined
  return new CodeReviewIntegrationTargetStore(input.store.repository).targetByBranch(
    input.command.targetBranch!,
  )
}

function planLandingReview(input: IntegrationInput) {
  if (input.command.integrationReviewID)
    return { review: landReview(input, input.command.reason!), reusedRecorded: false } as const
  const recorded = recordedPlanLanding(input)
  if (recorded) return { review: recorded, reusedRecorded: true } as const
  return { review: landReview(input, input.command.reason!), reusedRecorded: false } as const
}

function planIntegrationFacts(input: IntegrationInput) {
  assertPlanIntegrable(input)
  const { head, target } = planIntegrationHead(input, registeredTarget(input))
  return {
    head,
    target,
    ...planLandingReview(input),
    adoptedSources: adoptionQualifications(input.review),
  }
}

function assertPlanLandingOwnerReviewed(
  input: IntegrationInput,
  target: CodeReviewIntegrationTarget,
): void {
  const landingTaskID = target.landingTaskID
  if (!landingTaskID || !target.taskIDs.includes(landingTaskID))
    throw new Error(
      "An enrolled integration target must name one of its tasks as the landing owner",
    )
  const review = input.review
  if (
    !review ||
    "problem" in review ||
    !review.sources.some((source) => source.taskID === landingTaskID)
  )
    throw new Error(
      "The plan's reviewed sources do not include its integration target landing task",
    )
}

function recordedMergedPlanCloseout(
  input: IntegrationInput,
  delivery: MergedDeliveryEvidence,
): Record<string, unknown> | undefined {
  if (input.plan.state !== "cleanup-blocked") return undefined
  const recorded = input.store.latestTransition<Record<string, unknown>>(
    input.plan.id,
    null,
    "INTEGRATION_RECORDED",
  )
  return recorded?.artifact === input.plan.artifact &&
    recorded.branch === input.command.targetBranch &&
    recorded.targetID === delivery.targetID &&
    recorded.mergedDelivery
    ? recorded
    : undefined
}

function recordMergedPlanCloseout(input: IntegrationInput) {
  const { store, db, plan, command } = input
  assertPlanIntegrable(input)
  const { head, target } = planIntegrationHead(input, registeredTarget(input))
  if (!target?.remote || !target.repository || !input.projectID || !input.mergedDelivery)
    throw new Error("The verified merged PR target changed before integration was recorded")
  const currentDelivery = verifiedMergedPlanDeliveryIn(db, store, {
    planID: plan.id,
    projectID: input.projectID,
    artifact: plan.artifact!,
    targetID: target.id,
    targetBranch: target.branch,
  })
  if (!currentDelivery || !sameMergedDeliveryEvidence(input.mergedDelivery, currentDelivery))
    throw new Error("The verified merged PR delivery changed before integration was recorded")
  const recorded = recordedMergedPlanCloseout(input, currentDelivery)
  let closeoutReview: IntegrationReviewRecord | undefined
  if (!recorded) {
    closeoutReview = landMergedCloseoutReview(input, currentDelivery)
    const adoptionQualifications = closeoutReview.participants.flatMap((source) =>
      source.adoptionQualification
        ? [{ taskID: source.taskID, ...source.adoptionQualification }]
        : [],
    )
    store.record(plan.id, null, "INTEGRATION_RECORDED", {
      artifact: plan.artifact,
      branch: command.targetBranch,
      head,
      reason: command.reason,
      ...(adoptionQualifications.length ? { adoptionQualifications } : {}),
      targetID: target.id,
      mergedDelivery: currentDelivery,
      mergedCloseoutReview: {
        reviewID: closeoutReview.id,
        finalCommit: closeoutReview.finalCommit,
      },
    })
  }
  db.query(
    "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'cleaning'),reason=NULL,version=version+1 WHERE id=?",
  ).run(plan.id)
  return { status: "cleanup-requested", version: store.plan(plan.id)!.version }
}

/** Settle a plan using the Architect's recorded task closeouts. */
export function settleTaskDeliveredPlan(
  store: RunnerStore,
  planID: string,
  owner: string,
  fence: number,
) {
  const project = store.repository.projectDirectory
  const readLandings = (db: Database) => taskDeliveryLandingsIn(db, project, planID)
  if (!store.read(readLandings)) return
  store.fencedAtomic(owner, fence, (db) => {
    const taskDeliveries = readLandings(db)
    if (!taskDeliveries) return
    const updated = db
      .query<{ artifact: string }, [string, string]>(
        `UPDATE runner_plans SET state=lz_runner_transition('plan',state,'cleaning'),reason=NULL,version=version+1
       WHERE id=? AND project_directory=? AND state='accepted' AND artifact IS NOT NULL RETURNING artifact`,
      )
      .get(planID, project)
    if (!updated) return
    store.record(planID, null, "INTEGRATION_RECORDED", {
      artifact: updated.artifact,
      reason: "All task landings were recorded against their verified merged PRs.",
      taskDeliveries,
    })
  })
}

function recordPlanIntegration(input: IntegrationInput) {
  if (input.mergedDelivery) return recordMergedPlanCloseout(input)
  const { store, db, plan, command } = input
  const { head, target, review, reusedRecorded, adoptedSources } = planIntegrationFacts(input)
  if (target?.remote && target.repository) {
    const delivery = readPrDeliveryIn(db, store.repository.projectDirectory, target.id)
    if (delivery?.state === "merged") throw new Error("A merged PR requires a verified closeout")
    if (!reusedRecorded) {
      assertPlanLandingOwnerReviewed(input, target)
      if (!review.auditorFinalCommit)
        throw new Error("Cannot publish an integration without its completed Auditor review")
      const publicationTarget =
        input.review && !("problem" in input.review) ? input.review.publicationTarget : undefined
      if (!publicationTarget || publicationTarget.id !== target.id)
        throw new Error("The publication target changed while its review was being proven; retry")
      new CodeReviewIntegrationTargetStore(store.repository).advanceObservedHeadIn(
        db,
        target.id,
        publicationTarget.observedHead,
        review.auditorFinalCommit,
        input.now?.(),
      )
      enqueueTargetPublication(input, target, review.auditorFinalCommit)
      // Publication has its own lifecycle. The verified remote landing authorizes plan cleanup.
      db.query("UPDATE runner_plans SET version=version+1 WHERE id=?").run(plan.id)
      store.record(plan.id, null, "PLAN_PUBLICATION_REQUESTED", {
        artifact: plan.artifact,
        targetID: target.id,
        branch: target.branch,
        reviewedCommit: review.auditorFinalCommit,
      })
      return { status: "publication-requested", version: store.plan(plan.id)!.version }
    }
  }
  store.record(plan.id, null, "INTEGRATION_RECORDED", {
    artifact: plan.artifact,
    branch: command.targetBranch,
    head,
    reason: command.reason,
    ...(adoptedSources.length ? { adoptionQualifications: adoptedSources } : {}),
    ...review,
    ...(target ? { targetID: target.id } : {}),
  })
  db.query(
    "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'cleaning'),reason=NULL,version=version+1 WHERE id=?",
  ).run(plan.id)
  return { status: "cleanup-requested", version: store.plan(plan.id)!.version }
}

/** `currentBranch` and `currentHead` are legacy checkout observations; managed targets use targetHead. */
export function recordIntegration(
  store: RunnerStore,
  db: Database,
  plan: PlanRow,
  command: CommandInput,
  caller: string,
  currentBranch: string,
  currentHead: string,
  targetHead: string,
  proof?: IntegrationProof,
  managed?: ManagedTargetIntegration,
  projectID?: string,
  review?: ReviewLanding,
  mergedDelivery?: MergedDeliveryEvidence,
  mergedCloseoutReview?: MergedCloseoutReview,
  now?: () => number,
) {
  const input: IntegrationInput = {
    store,
    db,
    plan,
    command,
    caller,
    currentBranch,
    currentHead,
    targetHead,
    proof,
    managed,
    projectID,
    ...(review ? { review } : {}),
    ...(mergedDelivery ? { mergedDelivery } : {}),
    ...(mergedCloseoutReview ? { mergedCloseoutReview } : {}),
    ...(now ? { now } : {}),
  }
  return command.taskID ? recordTaskIntegration(input) : recordPlanIntegration(input)
}

function recordReconciledTarget(input: {
  store: RunnerStore
  db: Database
  plan: PlanRow
  command: CommandInput
  projectID: string
  observed: { head: string }
  targetStore: CodeReviewIntegrationTargetStore
  existing: NonNullable<ReturnType<CodeReviewIntegrationTargetStore["targetByBranch"]>>
}) {
  const { store, db, plan, command, projectID, observed, targetStore, existing } = input
  if (
    command.targetPullRequest !== undefined ||
    existing.target.projectID !== projectID ||
    existing.target.baseBranch !== command.targetBaseBranch ||
    existing.target.baseRevision !== command.targetBaseRevision ||
    existing.observedHead !== command.expectedTargetHead
  )
    throw new Error(
      "Target reconciliation must preserve the recorded project, base, task group and PR association",
    )
  const target = targetStore.reconcileObservedHeadIn(db, {
    targetID: existing.target.id,
    projectID,
    branch: command.targetBranch!,
    baseBranch: command.targetBaseBranch!,
    baseRevision: command.targetBaseRevision!,
    taskIDs: command.targetTaskIDs!,
    expectedHead: existing.observedHead,
    nextHead: observed.head,
  })
  store.record(plan.id, null, "INTEGRATION_TARGET_RECONCILED", {
    targetID: target.id,
    branch: target.branch,
    previousObservedHead: existing.observedHead,
    observedHead: observed.head,
    reason: command.reason,
  })
  db.query("UPDATE runner_plans SET version=version+1 WHERE id=?").run(plan.id)
  return {
    status: "integration-target-reconciled",
    version: plan.version + 1,
    target,
    previousObservedHead: existing.observedHead,
    observedHead: observed.head,
  }
}

type EnrollmentBaseHead = { head: string; remote?: string }

function assertFreshEnrollmentBase(command: CommandInput, observed: EnrollmentBaseHead) {
  if (observed.head === command.targetBaseRevision) return
  throw new Error(
    observed.remote
      ? `Selected target base is stale; use git ls-remote --heads to read refs/heads/${command.targetBaseBranch} on ${observed.remote}. Review the new comparison before retrying with its targetBaseRevision.`
      : "Selected target base is stale; re-inspect the local base branch before creating it",
  )
}

function recordSelectedTarget(input: {
  store: RunnerStore
  db: Database
  plan: PlanRow
  command: CommandInput
  projectID: string
  observed: {
    head: string
    advanced: boolean
    baseBranchHead: EnrollmentBaseHead
    remote?: string
    repository?: string
  }
  targetStore: CodeReviewIntegrationTargetStore
  existing: ReturnType<CodeReviewIntegrationTargetStore["targetByBranch"]>
}) {
  const { store, db, plan, command, projectID, observed, targetStore, existing } = input
  const planDelivery = PlanInput.parse(JSON.parse(plan.body)).delivery
  if (!existing) assertFreshEnrollmentBase(command, observed.baseBranchHead)
  const delivery =
    observed.remote && observed.repository
      ? {
          remote: observed.remote,
          repository: observed.repository,
          landingTaskID:
            command.landingTaskID ?? existing?.target.landingTaskID ?? command.targetTaskIDs![0]!,
          mergePolicy:
            command.mergePolicy ??
            (existing
              ? (existing.target.mergePolicy ?? "manual")
              : (planDelivery?.mergePolicy ?? "manual")),
          stackPolicy: command.stackPolicy ?? existing?.target.stackPolicy ?? "independent",
          reviewPolicy:
            command.reviewPolicy ??
            (existing ? existing.target.reviewPolicy : planDelivery?.reviewPolicy),
        }
      : undefined
  const result = targetStore.createOrExtendIn(db, {
    projectID,
    taskIDs: command.targetTaskIDs!,
    branch: command.targetBranch!,
    baseBranch: command.targetBaseBranch!,
    baseRevision: command.targetBaseRevision!,
    expectedHead: command.expectedTargetHead!,
    currentHead: observed.head,
    ...delivery,
    advanced: observed.advanced,
    ...(command.targetPullRequest !== undefined ? { pullRequest: command.targetPullRequest } : {}),
  })
  if (result.target.repository) {
    const { dependencies } = PlanInput.parse(JSON.parse(plan.body))
    for (const edge of dependencies) {
      if (
        !edge.reviewedParent ||
        ![edge.prerequisite, edge.successor].some((id) => result.target.taskIDs.includes(id))
      )
        continue
      const parent = targetStore.targetForTask(edge.prerequisite)?.target
      const child = targetStore.targetForTask(edge.successor)?.target
      if (
        parent?.repository &&
        child?.repository &&
        !validStackTargets(edge.prerequisite, parent, child) &&
        !(
          parent.landingTaskID === edge.prerequisite &&
          landedParentCommitIn(db, store.repository.projectDirectory, parent, child)
        )
      )
        throw new Error(
          "The child must target its landing parent's branch in the same GitHub repository",
        )
    }
  }
  store.record(plan.id, null, "INTEGRATION_TARGET_RECORDED", {
    target: result.target,
    observedHead: observed.head,
    created: result.created,
    reason: command.reason,
  })
  db.query("UPDATE runner_plans SET version=version+1 WHERE id=?").run(plan.id)
  return {
    status: result.created ? "integration-target-recorded" : "integration-target-updated",
    version: plan.version + 1,
    target: result.target,
    observedHead: observed.head,
  }
}

export function recordIntegrationTarget(
  store: RunnerStore,
  db: Database,
  plan: PlanRow,
  command: CommandInput,
  projectID: string,
  observed: {
    head: string
    /** The recorded head of an existing target is an ancestor of `head`: it moved, not rewritten. */
    advanced: boolean
    baseBranchHead: EnrollmentBaseHead
    baseRevision: string
    baseIsAncestor: boolean | undefined
    remote?: string
    repository?: string
  },
) {
  if (
    command.action !== "integration-target" ||
    !command.targetBranch ||
    !command.expectedTargetHead ||
    !command.targetBaseBranch ||
    !command.targetBaseRevision ||
    !command.targetTaskIDs?.length ||
    !command.reason
  )
    throw new Error("Integration target setup requires its branch, base, task group and reason")
  if (!command.reconcileTargetHead && observed.head !== command.expectedTargetHead)
    throw new Error("Integration target head changed; re-inspect before recording it")
  if (observed.baseRevision !== command.targetBaseRevision || observed.baseIsAncestor === false)
    throw new Error("Selected target base is unavailable or is not an ancestor of the target head")
  if (command.targetTaskIDs.some((taskID) => !store.repository.get(taskID)))
    throw new Error("Integration target tasks must belong to this project")
  const targetStore = new CodeReviewIntegrationTargetStore(store.repository)
  const existing = targetStore.targetByBranch(command.targetBranch)
  const enrollment = observed.repository !== undefined
  if (
    (command.landingTaskID !== undefined ||
      command.mergePolicy !== undefined ||
      command.stackPolicy !== undefined) &&
    !enrollment
  )
    throw new Error("Integration delivery settings require an explicitly named Git remote")
  if (enrollment) {
    if (
      command.landingTaskID &&
      !command.targetTaskIDs.includes(command.landingTaskID) &&
      !existing?.target.taskIDs.includes(command.landingTaskID)
    )
      throw new Error("Integration target landing task must belong to its selected tasks")
    if (command.targetBranch === command.targetBaseBranch)
      throw new Error("GitHub delivery targets require a branch distinct from their base")
  }

  const targetInput = {
    store,
    db,
    plan,
    command,
    projectID,
    observed,
    targetStore,
    existing,
  }
  return command.reconcileTargetHead
    ? recordReconciledTarget({
        ...targetInput,
        existing: existing!,
      })
    : recordSelectedTarget(targetInput)
}
