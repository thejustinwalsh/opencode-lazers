import { existsSync } from "node:fs"
import { retainedContinuationRoute } from "./attempt-model.ts"
import { workerHasBackgroundWork } from "./host.ts"
import { resumingFailedTaskInRunningPlan } from "./plan-commands.ts"

import type { HostSession } from "./host.ts"
import { PlanInput } from "./schema.ts"
import type { CommandInput as PlanCommand } from "./schema.ts"
import type { PlanRow, AttemptRow, EffectRow, NodeRow } from "./store.ts"
import { terminalWorkerContinuationProblem as checkTerminalWorkerContinuation } from "./interrupted-continuation.ts"
import type { CommandContext } from "./runtime-helpers.ts"
import type { ArchitectOwnership } from "./architect-ownership.ts"
import type { Dispatch } from "./dispatch.ts"
import type { RetainedRepairRecords } from "./retained-repair-records.ts"
import type { WorkerObservation } from "./worker-observation.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import { terminalWorkerHoldForContinuation } from "./terminal-worker-hold.ts"
import { samePhysicalWorkspace } from "./workspace-location.ts"

/** What `ContinuationPreparation` reads from the coordinator and its sibling modules; calls are lazy arrows. */
export type ContinuationPreparationDeps = {
  matchesWorkerInput: WorkerObservation["matchesWorkerInput"]
  interruptedChecksFor: (plan: PlanRow, attempt: AttemptRow) => EffectRow[]
  preparationAllowed: Dispatch["preparationAllowed"]
  retainedRepairBinding: RetainedRepairRecords["retainedRepairBinding"]
  validArchitect: ArchitectOwnership["validArchitect"]
}

/**
 * Continuation preparation: why a terminal worker cannot continue, and the resume, terminal and
 * combined-verification continuation checks the commands run. Moved out of `TaskRuntime` without
 * rewriting; the private aliases below keep the member bodies identical to what they were.
 */
export class ContinuationPreparation {
  private readonly matchesWorkerInput: ContinuationPreparationDeps["matchesWorkerInput"]
  private readonly interruptedChecksFor: ContinuationPreparationDeps["interruptedChecksFor"]
  private readonly preparationAllowed: ContinuationPreparationDeps["preparationAllowed"]
  private readonly retainedRepairBinding: ContinuationPreparationDeps["retainedRepairBinding"]
  private readonly validArchitect: ContinuationPreparationDeps["validArchitect"]

  constructor(
    private readonly core: RuntimeCore,
    deps: ContinuationPreparationDeps,
  ) {
    this.matchesWorkerInput = (...args) => deps.matchesWorkerInput(...args)
    this.interruptedChecksFor = (...args) => deps.interruptedChecksFor(...args)
    this.preparationAllowed = (...args) => deps.preparationAllowed(...args)
    this.retainedRepairBinding = (...args) => deps.retainedRepairBinding(...args)
    this.validArchitect = deps.validArchitect
  }

  private get projectID() {
    return this.core.projectID
  }

  private get directory() {
    return this.core.directory
  }

  private get host() {
    return this.core.host
  }

  private get store() {
    return this.core.store
  }

  terminalWorkerContinuationProblem(
    plan: PlanRow,
    command: PlanCommand,
    caller: string,
    owner: HostSession | null | undefined,
    worker: HostSession | null | undefined,
  ) {
    const taskID = command.taskID
    const attempt = taskID
      ? this.store
          .attempts(plan.id)
          .filter((candidate) => candidate.task_id === taskID)
          .at(-1)
      : undefined
    const node = taskID
      ? this.store.nodes(plan.id).find((candidate) => candidate.task_id === taskID)
      : undefined
    const stopObservation = taskID
      ? this.store.latestTransition<Record<string, unknown>>(plan.id, taskID, "WORKER_STOPPED")
      : undefined
    const planHoldObservation = terminalWorkerHoldForContinuation(
      this.store,
      plan,
      node,
      attempt,
      worker?.turn?.inputID,
      this.matchesWorkerInput,
    )
    const continuation = retainedContinuationRoute(this.store, plan, attempt)
    const effects = this.store.effects(plan.id)
    const stoppedRepair = Boolean(attempt && this.stoppedRepair(plan, node, attempt))
    // Every input the journal shows delivered to this attempt's own session and workspace.
    const deliveredInputs = new Set<unknown>()
    for (const effect of effects) {
      if (
        !attempt ||
        effect.attempt_id !== attempt.id ||
        effect.kind !== "prompt" ||
        effect.state !== "completed"
      )
        continue
      try {
        const payload = JSON.parse(effect.payload)
        if (payload.sessionID === attempt.session_id && payload.workspace === attempt.workspace)
          deliveredInputs.add(payload.messageID)
      } catch {
        // An unreadable payload names no delivered input.
      }
    }
    // A stopped repair may hold a reservation that was never sent; its worker is then still on the
    // last input that was. A reservation found in the session without a delivery is not that case.
    const onDeliveredInput = (inputID: string | null | undefined) =>
      Boolean(
        stoppedRepair &&
        inputID &&
        (deliveredInputs.has(inputID) ||
          this.retainedRepairBinding(attempt!)?.admissionInputID === inputID) &&
        (deliveredInputs.has(attempt!.message_id) ||
          !worker?.messages.some((message) => message.id === attempt!.message_id)),
      )
    let taskCurrent = false
    if (attempt) {
      try {
        const admitted = PlanInput.parse(JSON.parse(plan.body)).nodes.find(
          (candidate) => candidate.taskID === attempt.task_id,
        )
        const task = this.store.repository.get(attempt.task_id)
        taskCurrent = Boolean(
          admitted &&
          task &&
          task.revision === admitted.revision &&
          task.provenance.projectID === this.projectID &&
          task.provenance.projectDirectory === this.directory &&
          !this.store.repository.taskDisposition(task.id),
        )
      } catch {
        taskCurrent = false
      }
    }
    return checkTerminalWorkerContinuation({
      plan: continuation.plan,
      node,
      attempt,
      model: continuation.model,
      latestAttemptID: attempt?.id,
      commandTaskID: command.taskID,
      commandAttemptID: command.attemptID,
      caller,
      owner,
      worker,
      projectID: this.projectID,
      taskCurrent,
      assignedInputMatches: Boolean(
        attempt &&
        worker?.turn &&
        (this.matchesWorkerInput(attempt, worker.turn.inputID) ||
          onDeliveredInput(worker.turn.inputID)),
      ),
      stopObservation,
      planHoldObservation,
      retainedSession: Boolean(
        attempt &&
        effects.some((effect) => {
          if (
            effect.attempt_id !== attempt.id ||
            effect.kind !== "session" ||
            effect.state !== "completed"
          )
            return false
          try {
            return JSON.parse(effect.payload).sessionID === attempt.session_id
          } catch {
            return false
          }
        }),
      ),
      retainedPrompt: Boolean(
        attempt &&
        (stoppedRepair ? deliveredInputs.size > 0 : deliveredInputs.has(attempt.message_id)),
      ),
      stoppedRepair,
      hasUnresolvedEffects: effects.some((effect) =>
        ["intended", "uncertain"].includes(effect.state),
      ),
      reservationAvailable: attempt ? this.preparationAllowed(attempt) : false,
    })
  }
  /**
   * `resume` without a task re-runs the combined check on the current
   * candidate. It needs a live Architect and a blocked, unaccepted plan; no
   * earlier receipt, fingerprint or deadline has to match.
   */
  assertCombinedVerificationResume(
    plan: PlanRow,
    command: PlanCommand,
    ownerSession: HostSession | null | undefined,
  ) {
    if (
      !command.reason?.trim() ||
      command.attemptID !== undefined ||
      command.workspaceMode !== undefined ||
      command.baseCommit !== undefined
    )
      throw new Error("Plan-level verification resume requires only a reason, not task controls")
    if (!this.validArchitect(ownerSession))
      throw new Error("Combined verification resume requires the current same-project Architect")
    if (plan.state !== "blocked" || plan.artifact !== null)
      throw new Error("Combined verification resume requires a blocked, unaccepted plan")
  }
  /** Resume of a task: the worker continuation its latest attempt allows. */
  async prepareResumeContinuation(
    old: PlanRow,
    command: PlanCommand,
    caller: string,
    ownerSession: HostSession | null | undefined,
    taskID: string,
  ): Promise<Pick<CommandContext, "terminalContinuation" | "terminalRepairContinuation">> {
    const attempt = this.store
      .attempts(old.id)
      .filter((candidate) => candidate.task_id === taskID)
      .at(-1)
    const interruptedVerification = Boolean(
      attempt?.state === "verifying" && this.interruptedChecksFor(old, attempt).length > 0,
    )
    if (!attempt || interruptedVerification)
      return { terminalContinuation: undefined, terminalRepairContinuation: undefined }
    if (this.continuesTerminally(old, attempt))
      return this.prepareTerminalContinuation(old, command, caller, ownerSession, attempt)
    if (
      resumingFailedTaskInRunningPlan(
        command.action,
        old.state,
        this.store.node(old.id, taskID)?.state,
        attempt.state,
      ) &&
      command.attemptID === attempt.id
    )
      await this.assertIdleFailedWorker(attempt)
    return { terminalContinuation: undefined, terminalRepairContinuation: undefined }
  }
  private async assertIdleFailedWorker(attempt: AttemptRow) {
    const worker = await this.host.session(attempt.session_id, { messages: true })
    if (
      !worker ||
      worker.id !== attempt.session_id ||
      worker.projectID !== this.projectID ||
      worker.metadata?.lazersAttemptID !== attempt.id ||
      worker.directory !== attempt.workspace ||
      worker.archived
    )
      throw new Error("Native worker session is not the owned attempt")
    if (
      worker.busy ||
      worker.pendingInput ||
      worker.observationUnstable ||
      (worker.pendingPermissions ?? 0) > 0 ||
      (worker.pendingForms ?? 0) > 0 ||
      workerHasBackgroundWork(worker)
    )
      throw new Error("Native worker is not idle")
  }
  /** Whether the attempt's worker resumes through an exact terminal continuation. */
  private continuesTerminally(plan: PlanRow, attempt: AttemptRow) {
    if (attempt.state === "running" || attempt.state === "verifying") return true
    const node = this.store
      .nodes(plan.id)
      .find((candidate) => candidate.task_id === attempt.task_id)
    if (this.stoppedRepair(plan, node, attempt)) return true
    return (
      attempt.state === "failed" &&
      this.store.latestTransition<Record<string, unknown>>(
        plan.id,
        attempt.task_id,
        "WORKER_STOPPED",
      )?.outcome === "failed"
    )
  }
  /**
   * A retained repair whose attempt stopped, or whose reserved prompt is held, continues its own
   * worker: a generic resume would reserve an input that names no native turn to continue from.
   */
  private stoppedRepair(plan: PlanRow, node: NodeRow | undefined, attempt: AttemptRow) {
    const stopped =
      ["failed", "cancelled", "exhausted"].includes(attempt.state) && node?.state === attempt.state
    const held = attempt.state === "preparing" && node?.state === "running"
    return (
      (stopped || held) &&
      this.store.latestRetainedRepair<{ attemptID?: unknown }>(plan.id, attempt.task_id)
        ?.attemptID === attempt.id
    )
  }
  async prepareTerminalContinuation(
    old: PlanRow,
    command: PlanCommand,
    caller: string,
    ownerSession: HostSession | null | undefined,
    attempt: AttemptRow,
  ): Promise<Pick<CommandContext, "terminalContinuation" | "terminalRepairContinuation">> {
    if (!command.attemptID || command.attemptID !== attempt.id)
      throw new Error("Terminal worker continuation requires the exact latest attemptID")
    const node = this.store.nodes(old.id).find((candidate) => candidate.task_id === attempt.task_id)
    if (
      this.stoppedRepair(old, node, attempt) &&
      (!existsSync(attempt.workspace) ||
        !(await this.host.worktrees()).some((workspace) =>
          samePhysicalWorkspace(workspace, attempt.workspace),
        ))
    )
      throw new Error("The retained repair's native worktree is gone")
    const worker = await this.host.session(attempt.session_id, { messages: true })
    const problem = this.terminalWorkerContinuationProblem(
      old,
      command,
      caller,
      ownerSession,
      worker,
    )
    if (problem) throw new Error(problem)
    const terminalContinuation = {
      attemptID: attempt.id,
      messageID: attempt.message_id,
      inputID: worker!.turn!.inputID!,
      worker: worker!,
    }
    let terminalRepairContinuation: { operationID: string; owner: string } | undefined
    const latestRepair = this.store.latestRetainedRepair<{ attemptID?: unknown }>(
      old.id,
      attempt.task_id,
    )
    if (latestRepair?.attemptID === attempt.id) {
      const repair = this.retainedRepairBinding(attempt)
      if (!repair)
        throw new Error(
          "Retained repair session, workspace or route changed since it was requested",
        )
      terminalRepairContinuation = { operationID: repair.operationID, owner: repair.owner }
    }
    return { terminalContinuation, terminalRepairContinuation }
  }
  assertTerminalContinuation(ctx: CommandContext, plan: PlanRow, attempt: AttemptRow | undefined) {
    const { command, caller, ownerSession, terminalContinuation, terminalRepairContinuation } = ctx
    const retainedMode = this.store.isPlanHomeWorkspace(plan.id, attempt!.workspace)
      ? "shared"
      : "isolated"
    if (
      (command.workspaceMode !== undefined && command.workspaceMode !== retainedMode) ||
      (command.baseCommit !== undefined && command.baseCommit !== attempt!.base_commit)
    )
      throw new Error("Terminal continuation preserves its workspace and baseline")
    const problem = this.terminalWorkerContinuationProblem(
      plan,
      command,
      caller,
      ownerSession,
      terminalContinuation!.worker,
    )
    if (problem) throw new Error(problem)
    if (terminalContinuation!.worker.turn?.inputID !== terminalContinuation!.inputID)
      throw new Error("Native terminal observation changed before continuation admission")
    const latestRepair = this.store.latestRetainedRepair<{ attemptID?: unknown }>(
      plan.id,
      attempt!.task_id,
    )
    const currentRepair = this.retainedRepairBinding(attempt!)
    if (
      (latestRepair?.attemptID === attempt!.id &&
        (!terminalRepairContinuation ||
          !currentRepair ||
          currentRepair.operationID !== terminalRepairContinuation.operationID)) ||
      (terminalRepairContinuation && latestRepair?.attemptID !== attempt!.id)
    )
      throw new Error("Retained repair changed before the continuation was reserved")
  }
}
