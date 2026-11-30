import { randomUUID } from "node:crypto"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { isAncestorAsync } from "../integration/git.ts"
import { proofForArtifact, requireIntegration } from "../integration-proof.ts"
import { integrationTaskSources } from "../integration/task-sources.ts"
import { localTargetRef, resolveLocalTargetHead } from "../integration/target-ref.ts"
import { PlanInput } from "../schema.ts"
import { runbook } from "../../guidance/index.ts"
import type { IntegrationReviewInput, IntegrationReviewCheck } from "./contract.ts"
import type { IntegrationReviewContext } from "./context.ts"
import { IntegrationReviewStore } from "./store.ts"

type StageCommand = Extract<IntegrationReviewInput, { action: "stage" }>

function taskCheck(taskID: string, id: string, command: string): IntegrationReviewCheck {
  return { id: `task:${taskID}:${id}`, scope: "task", taskID, command }
}

function combinedCheck(id: string, command: string): IntegrationReviewCheck {
  return { id: `combined:${id}`, scope: "combined", taskID: null, command }
}

function reviewTaskIDs(input: StageCommand, planInput: PlanInput) {
  if (!input.taskID) {
    if (input.taskIDs)
      throw new Error("Plan-scoped review derives its tasks from the accepted plan")
    return {
      scope: "plan" as const,
      taskIDs: planInput.nodes.map(({ taskID }) => taskID).toSorted(),
    }
  }
  const taskIDs = [...(input.taskIDs ?? [input.taskID])].toSorted()
  if (!taskIDs.includes(input.taskID))
    throw new Error("The primary task must belong to the staged batch")
  if (new Set(taskIDs).size !== taskIDs.length) throw new Error("Review task IDs must be unique")
  return { scope: "task" as const, taskIDs }
}

function stageSources(context: IntegrationReviewContext, input: StageCommand, taskIDs: string[]) {
  const selectedAttemptIDs = new Map(
    (input.attemptIDs ?? []).map(({ taskID, attemptID }) => [taskID, attemptID]),
  )
  if (selectedAttemptIDs.size !== (input.attemptIDs ?? []).length)
    throw new Error("Select each task attempt only once")
  if ([...selectedAttemptIDs.keys()].some((taskID) => !taskIDs.includes(taskID)))
    throw new Error("Attempt selections must belong to the staged review participants")
  return integrationTaskSources(context.store, taskIDs, selectedAttemptIDs)
}

function participantForStage(
  context: IntegrationReviewContext,
  input: StageCommand,
  planID: string,
  scope: "task" | "plan",
  taskID: string,
  sources: ReturnType<typeof integrationTaskSources>,
) {
  const source = sources.get(taskID)
  if (source?.node.state !== "accepted" || !source.node.artifact)
    throw new Error(`Review participant ${taskID} has no accepted artifact`)
  if (taskID === input.taskID && source.node.plan_id !== planID)
    throw new Error("The primary review task must belong to the selected plan")
  if (scope === "plan" && source.node.plan_id !== planID)
    throw new Error("Plan-scoped review participants must belong to the selected plan")
  const attempt = source.attempts[0]
  if (!attempt || source.attempts.length !== 1)
    throw new Error(
      source.attempts.length > 1
        ? `Review participant ${taskID} has multiple matching attempts; select integrationAttempts explicitly`
        : `Review participant ${taskID} has no retained accepted attempt`,
    )
  const task = context.store.repository.get(taskID)
  if (!task) throw new Error(`Review participant ${taskID} is unavailable in this project`)
  return {
    taskID,
    attemptID: attempt.id,
    artifact: source.node.artifact,
    baseCommit: attempt.base_commit,
    checks: task.proposal.verification.map(({ id, command }) => taskCheck(taskID, id, command)),
  }
}

function stageParticipants(
  context: IntegrationReviewContext,
  input: StageCommand,
  planID: string,
  scope: "task" | "plan",
  taskIDs: string[],
  sources: ReturnType<typeof integrationTaskSources>,
) {
  return taskIDs.map((taskID) =>
    participantForStage(context, input, planID, scope, taskID, sources),
  )
}

function stageArtifact(
  input: StageCommand,
  planArtifact: string | null,
  scope: "task" | "plan",
  sources: ReturnType<typeof integrationTaskSources>,
) {
  if (scope === "plan") {
    if (!planArtifact || planArtifact !== input.artifact)
      throw new Error("Plan-scoped review must bind the exact accepted combined artifact")
    return planArtifact
  }
  if (!input.taskID || sources.get(input.taskID)?.node.artifact !== input.artifact)
    throw new Error("Task-scoped review must bind the exact accepted primary task artifact")
  return input.artifact
}

async function verifyReviewCandidate(
  context: IntegrationReviewContext,
  plan: NonNullable<ReturnType<IntegrationReviewContext["store"]["plan"]>>,
  planInput: PlanInput,
  input: StageCommand,
  scope: "task" | "plan",
  artifact: string,
  participants: ReturnType<typeof stageParticipants>,
) {
  const directory = context.store.planGitDirectory(plan.id)
  const currentTargetHead = await resolveLocalTargetHead(directory, input.targetBranch)
  if (currentTargetHead !== input.expectedTargetHead)
    throw new Error("Target head changed; inspect the branch and stage its exact current candidate")

  const storedTarget = new CodeReviewIntegrationTargetStore(
    context.store.repository,
  ).targetByBranch(input.targetBranch)
  let targetID: string | null = null
  let targetBaselineHead = planInput.baseCommit
  if (storedTarget) {
    if (storedTarget.target.projectID !== context.projectID)
      throw new Error("Integration target belongs to another OpenCode project")
    if (participants.some(({ taskID }) => !storedTarget.target.taskIDs.includes(taskID)))
      throw new Error("Every staged task must belong to the selected integration target")
    if (!(await isAncestorAsync(directory, storedTarget.observedHead, currentTargetHead)))
      throw new Error("Recorded target head is rewritten; reconcile the target before staging")
    targetID = storedTarget.target.id
    targetBaselineHead = storedTarget.observedHead
  }

  const primaryAttemptID = input.taskID
    ? participants.find(({ taskID }) => taskID === input.taskID)!.attemptID
    : undefined
  const candidateProof = await proofForArtifact(
    (run) => context.store.repository.read(run),
    directory,
    {
      artifact,
      ...(primaryAttemptID ? { attemptID: primaryAttemptID } : {}),
      target: localTargetRef(input.targetBranch),
    },
  )
  if (candidateProof.head !== currentTargetHead)
    throw new Error("Target head moved while the candidate artifact was being verified")
  requireIntegration(
    candidateProof,
    artifact,
    scope === "plan" ? "The accepted combined artifact" : "The accepted task artifact",
    `branch ${input.targetBranch}`,
  )
  for (const participant of participants) {
    const proof = await proofForArtifact((run) => context.store.repository.read(run), directory, {
      artifact: participant.artifact,
      attemptID: participant.attemptID,
      base: participant.baseCommit,
      target: localTargetRef(input.targetBranch),
    })
    if (proof.head !== currentTargetHead)
      throw new Error("Target head moved while participant artifacts were being verified")
    requireIntegration(
      proof,
      participant.artifact,
      `Accepted task artifact ${participant.taskID}`,
      `branch ${input.targetBranch}`,
    )
  }
  return { currentTargetHead, targetID, targetBaselineHead }
}

/** Architect-owned, exact candidate staging. Target selection is not a review. */
export async function stageIntegrationReview(
  context: IntegrationReviewContext,
  input: StageCommand,
  actor: string,
) {
  const plan = context.store.plan(input.planID)
  if (!plan) throw new Error("Plan not found")
  if (plan.state === "integrated")
    throw new Error("An already-integrated candidate does not need a new review")
  const planInput = PlanInput.parse(JSON.parse(plan.body))
  const { scope, taskIDs } = reviewTaskIDs(input, planInput)
  if (scope === "plan" && !["accepted", "cleanup-blocked"].includes(plan.state))
    throw new Error("Plan-scoped review requires an accepted combined candidate")

  const sources = stageSources(context, input, taskIDs)
  const participants = stageParticipants(context, input, plan.id, scope, taskIDs, sources)
  const artifact = stageArtifact(input, plan.artifact, scope, sources)
  const candidate = await verifyReviewCandidate(
    context,
    plan,
    planInput,
    input,
    scope,
    artifact,
    participants,
  )
  const { currentTargetHead, targetID, targetBaselineHead } = candidate

  const checks = [
    ...participants.flatMap(({ checks: participantChecks }) => participantChecks),
    ...(scope === "plan" || taskIDs.length > 1
      ? planInput.verification.map(({ id, command }) => combinedCheck(id, command))
      : []),
  ]
  const review = new IntegrationReviewStore(context.store.repository).stage(
    {
      id: randomUUID(),
      projectDirectory: context.store.repository.projectDirectory,
      requestID: input.requestID,
      planID: plan.id,
      scope,
      taskID: scope === "task" ? input.taskID! : null,
      taskIDs,
      artifact,
      targetID,
      targetBranch: input.targetBranch,
      targetBaselineHead,
      candidateHead: currentTargetHead,
      checks,
      participants: participants.map(
        ({
          taskID,
          attemptID,
          artifact: sourceArtifact,
          baseCommit,
          checks: participantChecks,
        }) => ({
          taskID,
          attemptID,
          artifact: sourceArtifact,
          baseCommit,
          checks: participantChecks,
        }),
      ),
      reason: input.reason,
    },
    actor,
    context.now(),
  )
  return {
    status: "review-staged",
    review,
    actions: review.state === "staged" ? ["start"] : ["inspect", "resume"],
    guidance: runbook("integration-review"),
  }
}
