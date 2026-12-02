import { attachRuntimeReceipts } from "./runtime-receipts.ts"
import { cancelledSharedSources } from "../plan-shared-sources.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { gitRun, isObjectID } from "../integration/git.ts"
import { proofForArtifact, requireIntegration } from "../integration-proof.ts"
import { resolveLocalTargetHead } from "../integration/target-ref.ts"
import { integrationTaskSources } from "../integration/task-sources.ts"
import { acceptedIntegrationSource } from "../integration/accepted-source.ts"
import { PlanInput } from "../schema.ts"
import type { PlanRow, RunnerStore } from "../store.ts"
import type {
  IntegrationReviewCheck,
  IntegrationReviewInput,
  IntegrationReviewParticipant,
  IntegrationReviewRecord,
} from "./contract.ts"

type StageCommand = Extract<IntegrationReviewInput, { action: "stage" }>

function selectedReviewAttempts(input: StageCommand, taskIDs: readonly string[]) {
  const choices = input.attemptIDs ?? []
  if (
    new Set(choices.map((choice) => choice.taskID)).size !== choices.length ||
    choices.some((choice) => !taskIDs.includes(choice.taskID))
  )
    throw new Error("Select at most one attempt for each staged review participant")
  return new Map(choices.map((selected) => [selected.taskID, selected.attemptID]))
}

/** The tasks one landing covers: the task or batch named, else every accepted task of the plan. */
export function integrationScope(
  store: RunnerStore,
  plan: PlanRow,
  taskID: string | undefined,
  batchTaskIDs: readonly string[] | undefined,
) {
  if (!taskID)
    return {
      scope: "plan" as const,
      taskID: null,
      // An incorporated task has no source of its own; it is part of another participant.
      taskIDs: store
        .nodes(plan.id)
        .filter((node) => node.state === "accepted")
        .map((node) => node.task_id)
        .toSorted(),
    }
  return {
    scope: "task" as const,
    taskID,
    taskIDs: [...(batchTaskIDs ?? [taskID])].toSorted(),
  }
}

/** Accepted sources of a landing as they are recorded now. */
function integrationParticipants(
  store: RunnerStore,
  taskIDs: readonly string[],
  selectedAttempts: ReadonlyMap<string, string>,
  projectID: string,
): IntegrationReviewParticipant[] {
  const sources = integrationTaskSources(store, taskIDs, selectedAttempts)
  return taskIDs.map((taskID) => {
    const source = acceptedIntegrationSource(
      store,
      sources.get(taskID),
      taskID,
      selectedAttempts.get(taskID),
      projectID,
    )
    return {
      taskID,
      attemptID: source.attemptID,
      artifact: source.artifact,
      // Preserve the established null-participant identity of adopted candidates.
      baseCommit: source.attemptID ? source.baseCommit : null,
      ...(source.adoptionQualification
        ? { adoptionQualification: source.adoptionQualification }
        : {}),
    }
  })
}

function declaredChecks(
  store: RunnerStore,
  planInput: PlanInput,
  scope: "task" | "plan",
  taskIDs: readonly string[],
): IntegrationReviewCheck[] {
  const task = taskIDs.flatMap((taskID) =>
    (store.repository.get(taskID)?.proposal.verification ?? []).map(({ id, command }) => ({
      id: `task:${taskID}:${id}`,
      scope: "task" as const,
      taskID,
      command,
    })),
  )
  if (scope === "task" && taskIDs.length === 1) return task
  return [
    ...task,
    ...planInput.verification.map(({ id, command }) => ({
      id: `combined:${id}`,
      scope: "combined" as const,
      taskID: null,
      command,
    })),
  ]
}

async function commitOf(directory: string, args: string[], problem: string) {
  const result = await gitRun(directory, args)
  if (result.code !== 0 || !isObjectID(result.stdout)) throw new Error(problem)
  return result.stdout
}

/** The immutable facts of one candidate: what is reviewed, from where, for which branch. */
export async function prepareIntegrationReview(
  store: RunnerStore,
  projectID: string,
  input: StageCommand,
): Promise<
  Pick<
    IntegrationReviewRecord,
    | "planID"
    | "scope"
    | "taskID"
    | "taskIDs"
    | "artifact"
    | "targetID"
    | "targetBranch"
    | "baselineHead"
    | "candidateHead"
    | "checks"
    | "participants"
    | "reason"
  >
> {
  const plan = store.plan(input.planID)
  if (!plan) throw new Error("Plan not found")
  if (["integrated", "cancelled", "cancelling"].includes(plan.state))
    throw new Error(`Plan is ${plan.state}; there is no candidate to review`)
  if (!input.taskID && input.taskIDs)
    throw new Error("Plan-scoped review derives its tasks from the accepted plan")
  if (input.taskID && input.taskIDs && !input.taskIDs.includes(input.taskID))
    throw new Error("The primary task must belong to the staged batch")
  if (!input.taskID && !["accepted", "cleanup-blocked"].includes(plan.state))
    throw new Error("Plan-scoped review requires an accepted combined candidate")
  const { scope, taskID, taskIDs } = integrationScope(store, plan, input.taskID, input.taskIDs)
  const participants = integrationParticipants(
    store,
    taskIDs,
    selectedReviewAttempts(input, taskIDs),
    projectID,
  )
  const accepted = taskID
    ? participants.find((participant) => participant.taskID === taskID)!.artifact
    : plan.artifact
  if (accepted !== input.artifact)
    throw new Error(`Stage the accepted ${scope} artifact ${accepted ?? "(none)"}`)

  const directory = store.planGitDirectory(plan.id)
  const planInput = PlanInput.parse(JSON.parse(plan.body))
  await resolveLocalTargetHead(directory, input.targetBranch)
  const candidateHead = await commitOf(
    directory,
    ["rev-parse", "--verify", `${input.candidate ?? input.artifact}^{commit}`],
    "The candidate commit is unavailable",
  )
  const target = new CodeReviewIntegrationTargetStore(store.repository).targetByBranch(
    input.targetBranch,
  )
  if (target && target.target.projectID !== projectID)
    throw new Error("Integration target belongs to another OpenCode project")
  if (target && taskIDs.some((id) => !target.target.taskIDs.includes(id)))
    throw new Error("Every staged task must belong to the selected integration target")
  // The reviewed range starts where the candidate left the target, so it covers what will land.
  const baselineHead = await commitOf(
    directory,
    [
      "merge-base",
      candidateHead,
      cancelledSharedSources(store, plan.id).length
        ? planInput.baseCommit
        : (target?.observedHead ?? planInput.baseCommit),
    ],
    "The candidate shares no history with the selected target",
  )
  for (const source of [
    { artifact: input.artifact, attemptID: null, baseCommit: null, taskID: "the plan" },
    ...participants,
  ])
    requireIntegration(
      await proofForArtifact((run) => store.repository.read(run), directory, {
        artifact: source.artifact,
        ...(source.attemptID ? { attemptID: source.attemptID } : {}),
        base: source.baseCommit,
        target: candidateHead,
      }),
      source.artifact,
      `Accepted artifact of ${source.taskID}`,
      `candidate ${candidateHead}`,
    )
  return {
    planID: plan.id,
    scope,
    taskID,
    taskIDs,
    artifact: input.artifact,
    targetID: target?.target.id ?? null,
    targetBranch: input.targetBranch,
    baselineHead,
    candidateHead,
    checks: attachRuntimeReceipts(
      store,
      plan.id,
      candidateHead,
      participants,
      declaredChecks(store, planInput, scope, taskIDs),
    ),
    participants,
    reason: input.reason,
  }
}
