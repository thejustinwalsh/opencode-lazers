import type { RetainedRepairSeed } from "./runtime-helpers.ts"
import { messageID, isCommitID } from "./runtime-helpers.ts"
import { attemptModel } from "./attempt-model.ts"
import { existsSync, realpathSync } from "node:fs"
import { commitIsAncestor, gitAsync } from "./artifacts.ts"
import type { HostSession } from "./host.ts"
import { PlanInput } from "./schema.ts"
import type { CommandInput as PlanCommand } from "./schema.ts"
import { PlanMovedDuringCommand } from "./plan-commands.ts"
import { attemptWorkerAgent } from "./worker-agent.ts"
import type { PlanRow, AttemptRow } from "./store.ts"
import { samePhysicalWorkspace } from "./workspace-location.ts"
import { observeReviewInput } from "./review-input.ts"
import type { ReviewInputBinding, ReviewInputEvidence } from "./review-input.ts"
import { retainedVerificationsForPlan } from "./retained-verification/store.ts"
import { sameProject } from "../project-key.ts"
import { taskChainBase } from "./task-chain-base.ts"

function requiredAttemptAgent(policy: string) {
  const agentID = attemptWorkerAgent(policy)
  if (!agentID) throw new Error("Review input attempt has no recorded native worker agent")
  return agentID
}
import type { ArchitectOwnership } from "./architect-ownership.ts"
import type { RetainedRepairRecords } from "./retained-repair-records.ts"
import type { WorkerObservation } from "./worker-observation.ts"
import type { RuntimeCore } from "./runtime-core.ts"

export function retainedArtifactIsBaseline(attempt: AttemptRow, attempts: readonly AttemptRow[]) {
  // A no-op retry may start at a prior task artifact. That is not an unchanged task baseline.
  return (
    attempt.artifact === attempt.base_commit &&
    attempt.artifact === taskChainBase(attempt, attempts)
  )
}

/** What `RetainedRepairPreparation` reads from the coordinator and its sibling modules; calls are lazy arrows. */
export type RetainedRepairPreparationDeps = {
  retainedAttemptModel: RetainedRepairRecords["retainedAttemptModel"]
  retainedRepairObservation: RetainedRepairRecords["retainedRepairObservation"]
  retainedRepairWorkerProblem: RetainedRepairRecords["retainedRepairWorkerProblem"]
  retainedRepairBackgroundProblem: RetainedRepairRecords["retainedRepairBackgroundProblem"]
  matchesWorkerInput: WorkerObservation["matchesWorkerInput"]
  validArchitect: ArchitectOwnership["validArchitect"]
}

/**
 * Retained repair preparation: preparing a retained repair, the dependent-task checks, and review-input reconciliation. Moved out of `TaskRuntime`
 * without rewriting; the private aliases below keep the member bodies identical to what they were.
 */
export class RetainedRepairPreparation {
  private readonly retainedAttemptModel: RetainedRepairPreparationDeps["retainedAttemptModel"]
  private readonly retainedRepairObservation: RetainedRepairPreparationDeps["retainedRepairObservation"]
  private readonly retainedRepairWorkerProblem: RetainedRepairPreparationDeps["retainedRepairWorkerProblem"]
  private readonly retainedRepairBackgroundProblem: RetainedRepairPreparationDeps["retainedRepairBackgroundProblem"]
  private readonly matchesWorkerInput: RetainedRepairPreparationDeps["matchesWorkerInput"]
  private readonly validArchitect: RetainedRepairPreparationDeps["validArchitect"]

  constructor(
    private readonly core: RuntimeCore,
    deps: RetainedRepairPreparationDeps,
  ) {
    this.retainedAttemptModel = (...args) => deps.retainedAttemptModel(...args)
    this.retainedRepairObservation = (...args) => deps.retainedRepairObservation(...args)
    this.retainedRepairWorkerProblem = (...args) => deps.retainedRepairWorkerProblem(...args)
    this.retainedRepairBackgroundProblem = (...args) =>
      deps.retainedRepairBackgroundProblem(...args)
    this.matchesWorkerInput = (...args) => deps.matchesWorkerInput(...args)
    this.validArchitect = deps.validArchitect
  }

  private get host() {
    return this.core.host
  }

  private get store() {
    return this.core.store
  }

  private get projectID() {
    return this.core.projectID
  }

  private get directory() {
    return this.core.directory
  }

  assertNoDispatchedDependents(plan: PlanRow, taskID: string, input: PlanInput) {
    const reachable = new Set<string>([taskID])
    let changed = true
    while (changed) {
      changed = false
      for (const edge of input.dependencies)
        if (reachable.has(edge.prerequisite) && !reachable.has(edge.successor)) {
          reachable.add(edge.successor)
          changed = true
        }
    }
    const dependentTask = [...reachable].find(
      (candidate) =>
        candidate !== taskID &&
        this.store.attempts(plan.id).some((attempt) => attempt.task_id === candidate),
    )
    if (dependentTask)
      throw new Error(
        `A dispatched transitive dependent prevents retained repair: ${dependentTask}`,
      )

    const dependentPlan = this.store.startedDependentPlan(plan.id)
    if (dependentPlan)
      throw new Error(
        `A dispatched cross-plan dependent prevents retained repair: ${dependentPlan.id}`,
      )
  }
  retainedRepairAttemptAccepted(plan: PlanRow, attempt: AttemptRow, taskRevision: number) {
    if (attempt.state === "accepted") return true
    if (attempt.state !== "failed") return false
    return this.store
      .atomic((db) => retainedVerificationsForPlan(db, this.directory, plan.id))
      .some(
        (operation) =>
          operation.state === "accepted" &&
          operation.projectID === this.projectID &&
          operation.taskID === attempt.task_id &&
          operation.taskRevision === taskRevision &&
          operation.attemptID === attempt.id &&
          operation.artifact === attempt.artifact &&
          operation.originalSessionID === attempt.session_id &&
          operation.originalMessageID === attempt.message_id,
      )
  }
  async prepareRetainedRepair(
    plan: PlanRow,
    command: PlanCommand,
    caller: string,
    ownerSession: HostSession | null | undefined,
  ): Promise<RetainedRepairSeed> {
    if (!command.taskID || !command.attemptID || !command.artifact || !command.reason?.trim())
      throw new Error(
        "Retained repair requires taskID, attemptID, exact artifact and concrete defect reason",
      )
    if (!this.validArchitect(ownerSession))
      throw new Error("Retained repair requires the current same-project Architect owner")
    if (!["running", "accepted", "blocked"].includes(plan.state))
      throw new Error("Retained repair requires a running, accepted or blocked, unintegrated plan")
    if (this.store.activeAdoptions(plan.id).length)
      throw new Error("A descendant adoption prevents retained repair")
    if (
      this.store.effects(plan.id).some((effect) => ["intended", "uncertain"].includes(effect.state))
    )
      throw new Error("Uncertain effects must be resolved before retained repair")

    const input = PlanInput.parse(JSON.parse(plan.body))
    const task = this.store.repository.get(command.taskID)
    const node = this.store.nodes(plan.id).find((item) => item.task_id === command.taskID)
    const attempts = this.store
      .attempts(plan.id)
      .filter((attempt) => attempt.task_id === command.taskID)
    const attempt = attempts.at(-1)
    const admitted = input.nodes.find((item) => item.taskID === command.taskID)
    if (
      !task ||
      !node ||
      !attempt ||
      attempt.id !== command.attemptID ||
      node.state !== "accepted" ||
      !this.retainedRepairAttemptAccepted(plan, attempt, task.revision) ||
      !admitted ||
      admitted.revision !== task.revision ||
      !sameProject(task.provenance.projectID, this.projectID) ||
      task.provenance.projectDirectory !== this.directory ||
      this.store.repository.taskDisposition(task.id)
    )
      throw new Error("Retained repair must name the latest accepted task and attempt")
    if (
      !isCommitID(command.artifact) ||
      attempt.artifact !== command.artifact ||
      node.artifact !== command.artifact
    )
      throw new Error("Retained repair artifact must exactly match the accepted task and attempt")

    let policy: { workspaceMode?: unknown }
    try {
      policy = JSON.parse(attempt.policy) as typeof policy
    } catch {
      throw new Error("Retained attempt policy is unavailable")
    }
    const attemptModel = this.retainedAttemptModel(plan, attempt)
    if (
      this.store.isPlanHomeWorkspace(plan.id, attempt.workspace) ||
      policy.workspaceMode !== "isolated" ||
      !attemptModel
    )
      throw new Error(
        "Retained repair requires the original isolated workspace and execution route",
      )

    const effects = this.store.effects(plan.id).filter((effect) => effect.attempt_id === attempt.id)
    const sessionEffect = effects.find((effect) => effect.kind === "session")
    const originalPrompt = effects.find(
      (effect) =>
        effect.kind === "prompt" &&
        (() => {
          try {
            const payload = JSON.parse(effect.payload)
            return (
              payload.messageID === attempt.message_id &&
              payload.sessionID === attempt.session_id &&
              payload.workspace === attempt.workspace
            )
          } catch {
            return false
          }
        })(),
    )
    if (sessionEffect?.state !== "completed" || originalPrompt?.state !== "completed")
      throw new Error("Retained session or assigned prompt is not conclusively owned")
    if (this.store.latestTransition(plan.id, task.id, "TASK_INTEGRATION_RECORDED"))
      throw new Error("Source-landed task work cannot be repaired in its retained workspace")

    this.assertNoDispatchedDependents(plan, task.id, input)
    if (!this.host.waitForSession)
      throw new Error("Public foreground wait is unavailable for retained repair")
    if (!existsSync(attempt.workspace)) throw new Error("Retained repair workspace is missing")
    const worktrees = await this.host.worktrees()
    if (
      !worktrees.some((directory) => samePhysicalWorkspace(directory, attempt.workspace)) ||
      this.store.isPlanHomeWorkspace(plan.id, attempt.workspace) ||
      realpathSync(await gitAsync(attempt.workspace, ["rev-parse", "--show-toplevel"])) !==
        realpathSync(attempt.workspace)
    )
      throw new Error("Retained repair requires the exact native-owned isolated worktree")
    const workspaceHead = await gitAsync(attempt.workspace, ["rev-parse", "HEAD"])
    if (
      (await gitAsync(attempt.workspace, ["rev-parse", `${command.artifact}^{commit}`])) !==
        command.artifact ||
      workspaceHead !== command.artifact
    )
      throw new Error("Retained repair artifact is missing or not the workspace HEAD")
    const home = this.store.planWorkspaceDirectory(plan.id)
    const sourceHead = await gitAsync(home, ["rev-parse", "HEAD"])
    if (
      !retainedArtifactIsBaseline(attempt, attempts) &&
      (await commitIsAncestor(home, command.artifact, sourceHead))
    )
      throw new Error("Source-landed task work cannot be repaired in its retained workspace")
    if (
      this.store
        .activeProjectAttempts()
        .some(
          (other) =>
            other.id !== attempt.id && samePhysicalWorkspace(other.workspace, attempt.workspace),
        )
    )
      throw new Error("Another active attempt owns the retained repair workspace")

    const previousMessageID = attempt.message_id
    await this.host.waitForSession(attempt.session_id)
    // Owner first, then one worker read: the freshest observation is the one that is validated.
    const currentOwner = await this.host.session(plan.owner)
    if (!this.validArchitect(currentOwner) || currentOwner.id !== caller)
      throw new Error("Retained repair owner changed during native observation")
    const observed = await this.host.session(attempt.session_id, { messages: true })
    const nativeInputID = observed?.turn?.inputID ?? undefined
    const backgroundProblem = this.retainedRepairBackgroundProblem(observed, nativeInputID)
    if (!nativeInputID || !this.matchesWorkerInput(attempt, nativeInputID))
      throw new Error("Retained repair requires the exact captured successful native input")
    const problem = this.retainedRepairWorkerProblem(
      plan,
      attempt,
      observed,
      nativeInputID,
      attemptModel,
    )
    if (backgroundProblem || problem || !observed)
      throw new Error(
        backgroundProblem ??
          problem ??
          "Retained worker input or ownership changed during repair admission",
      )
    if (this.store.plan(plan.id)?.version !== plan.version) throw new PlanMovedDuringCommand()
    return {
      taskID: task.id,
      attemptID: attempt.id,
      artifact: command.artifact,
      previousMessageID,
      nativeInputID,
      messageID: messageID(),
      operationID: crypto.randomUUID(),
      owner: caller,
      sessionID: attempt.session_id,
      workspace: attempt.workspace,
      model: attemptModel,
      workerObservation: this.retainedRepairObservation(observed),
    }
  }
  async prepareReviewInputReconciliation(
    plan: PlanRow,
    command: PlanCommand,
    caller: string,
    ownerSession: HostSession | null | undefined,
  ): Promise<{ binding: ReviewInputBinding; evidence: ReviewInputEvidence } | undefined> {
    if (command.reviewInputID === undefined) return undefined
    if (command.action !== "reconcile" || !command.taskID || !command.attemptID)
      throw new Error("Review input reconciliation requires reconcile, taskID and attemptID")
    if (!this.validArchitect(ownerSession))
      throw new Error(
        "Review input reconciliation requires the current same-project Architect owner",
      )
    if (!(["running", "blocked"] as const).includes(plan.state as "running" | "blocked"))
      throw new Error("Review input reconciliation requires a running or blocked plan")
    if (this.store.activeAdoptions(plan.id).length)
      throw new Error(
        "A descendant adoption is pending; review input reconciliation is unavailable",
      )

    const proposal = PlanInput.parse(JSON.parse(plan.body))
    const task = this.store.repository.get(command.taskID)
    const node = this.store.nodes(plan.id).find((item) => item.task_id === command.taskID)
    const latest = this.store
      .attempts(plan.id)
      .filter((attempt) => attempt.task_id === command.taskID)
      .at(-1)
    const proposalNode = proposal.nodes.find((item) => item.taskID === command.taskID)
    if (
      !task ||
      !node ||
      !proposalNode ||
      !latest ||
      latest.id !== command.attemptID ||
      !["running", "verifying"].includes(latest.state) ||
      node.state !== latest.state ||
      task.revision !== proposalNode.revision ||
      !sameProject(task.provenance.projectID, this.projectID) ||
      task.provenance.projectDirectory !== this.directory
    )
      throw new Error(
        "Review input reconciliation must name the exact current running or verifying task attempt",
      )

    const model = attemptModel(this.store, latest)
    const agentID = requiredAttemptAgent(latest.policy)
    const binding: ReviewInputBinding = {
      projectDirectory: this.directory,
      projectID: this.projectID,
      planID: plan.id,
      taskID: latest.task_id,
      attemptID: latest.id,
      sessionID: latest.session_id,
      agentID,
      workspace: latest.workspace,
      assignedMessageID: latest.message_id,
      reviewInputID: command.reviewInputID,
      ownerSessionID: plan.owner,
      commandRequestID: command.requestID,
      expectedPlanVersion: plan.version,
      model,
    }
    // Owner liveness first, then one worker read, so the evidence is the freshest state. The
    // transaction below separately fences durable reassignment/version/attempt races.
    const currentOwner = await this.host.session(plan.owner)
    if (!this.validArchitect(currentOwner) || currentOwner.id !== caller)
      throw new Error("Review input reconciliation owner is no longer current and active")
    const worker = await this.host.session(latest.session_id, { messages: true })
    if (!worker) throw new Error("Exact review-input worker session is unavailable")
    const evidence = observeReviewInput(worker, binding)
    return { binding, evidence }
  }
}
