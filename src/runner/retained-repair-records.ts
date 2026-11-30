import type { RetainedRepairRecord } from "./runtime-helpers.ts"
import { changedAttemptModel, retainedRepairModel } from "./attempt-model.ts"
import { sameModelSnapshot, sameNativeModel } from "./model-route.ts"
import { matchesAttemptWorkerAgent } from "./worker-agent.ts"
import { fingerprint } from "../identity.ts"
import type { HostSession } from "./host.ts"
import { ModelPolicy, PlanInput } from "./schema.ts"
import type { PlanRow, AttemptRow } from "./store.ts"
import { DispatchRouteDecisionSchema } from "../models/dispatch-resolution.ts"
import type { ArchitectOwnership } from "./architect-ownership.ts"
import type { Dispatch } from "./dispatch.ts"
import type { WorkerObservation } from "./worker-observation.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import { currentRetainedRepairAuthorityMatches } from "./retained-repair-recovery/authority.ts"

/** What `RetainedRepairRecords` reads from the coordinator and its sibling modules; calls are lazy arrows. */
export type RetainedRepairRecordsDeps = {
  validArchitect: ArchitectOwnership["validArchitect"]
  preparationAllowed: Dispatch["preparationAllowed"]
  backgroundBlockReason: WorkerObservation["backgroundBlockReason"]
}

/**
 * The retained-repair records: the stored repair for an attempt, its generation and prompt check,
 * and the model comparison helpers. Moved out of `TaskRuntime`
 * without rewriting; the private aliases below keep the member bodies identical to what they were.
 */
export class RetainedRepairRecords {
  private readonly validArchitect: RetainedRepairRecordsDeps["validArchitect"]
  private readonly preparationAllowed: RetainedRepairRecordsDeps["preparationAllowed"]
  private readonly backgroundBlockReason: RetainedRepairRecordsDeps["backgroundBlockReason"]

  constructor(
    private readonly core: RuntimeCore,
    deps: RetainedRepairRecordsDeps,
  ) {
    this.validArchitect = deps.validArchitect
    this.backgroundBlockReason = (...args) => deps.backgroundBlockReason(...args)
    this.preparationAllowed = (...args) => deps.preparationAllowed(...args)
  }

  private get store() {
    return this.core.store
  }

  private get projectID() {
    return this.core.projectID
  }

  private get host() {
    return this.core.host
  }

  sameModel(left: ModelPolicy | undefined, right: ModelPolicy | undefined) {
    return sameNativeModel(left, right)
  }
  retainedAttemptPlanModelMatches(plan: PlanRow, model: ModelPolicy) {
    try {
      const planModel = plan.model ? ModelPolicy.safeParse(JSON.parse(plan.model)) : undefined
      return Boolean(planModel?.success && sameModelSnapshot(model, planModel.data))
    } catch {
      return false
    }
  }
  retainedAttemptDecisionModel(
    plan: PlanRow,
    model: ModelPolicy,
    routeDecision: unknown,
  ): ModelPolicy | undefined {
    const decision = DispatchRouteDecisionSchema.safeParse(routeDecision)
    if (
      !decision.success ||
      decision.data.status !== "resolved" ||
      !sameModelSnapshot(model, decision.data.route)
    )
      return undefined
    if (
      decision.data.source === "explicit-plan-selection" &&
      !this.retainedAttemptPlanModelMatches(plan, model)
    )
      return undefined
    return model
  }
  retainedAttemptModel(plan: PlanRow, attempt: AttemptRow): ModelPolicy | undefined {
    const changed = changedAttemptModel(this.store, attempt)
    if (changed) return changed
    try {
      const policy = JSON.parse(attempt.policy) as {
        model?: unknown
        routeDecision?: unknown
      }
      const model = ModelPolicy.safeParse(policy.model)
      if (!model.success) return undefined
      if (policy.routeDecision === undefined)
        return this.retainedAttemptPlanModelMatches(plan, model.data) ? model.data : undefined
      return this.retainedAttemptDecisionModel(plan, model.data, policy.routeDecision)
    } catch {
      return undefined
    }
  }
  retainedRepairObservation(worker: HostSession) {
    return JSON.stringify({
      id: worker.id,
      parentID: worker.parentID ?? null,
      projectID: worker.projectID,
      directory: worker.directory,
      agent: worker.agent,
      archived: worker.archived,
      attemptID: worker.metadata?.lazersAttemptID,
      model: worker.model ?? null,
      busy: worker.busy,
      pendingInput: worker.pendingInput,
      pendingPermissions: worker.pendingPermissions,
      pendingForms: worker.pendingForms,
      observationUnstable: worker.observationUnstable ?? false,
      outcome: worker.outcome ?? null,
      turn: worker.turn ?? null,
      runningShells: worker.runningShells ?? 0,
      activeChildren: worker.activeChildren ?? 0,
      idleAt: worker.idleAt ?? null,
      messages: worker.messages.map((message) => ({ id: message.id, type: message.type ?? null })),
    })
  }
  retainedRepairWorkerProblem(
    plan: PlanRow,
    attempt: AttemptRow,
    worker: HostSession | null | undefined,
    expectedInputID: string,
    model: ModelPolicy,
    expectedOutcome: "succeeded" | "interrupted" | "failed" = "succeeded",
  ) {
    if (
      !worker ||
      worker.id !== attempt.session_id ||
      worker.projectID !== this.projectID ||
      worker.directory !== attempt.workspace ||
      !matchesAttemptWorkerAgent(worker.agent, attempt.policy) ||
      worker.archived ||
      worker.metadata?.lazersAttemptID !== attempt.id ||
      !this.sameModel(worker.model, model)
    )
      return "Retained repair worker identity, location, or route changed"
    if (
      worker.busy !== false ||
      worker.pendingInput !== false ||
      worker.observationUnstable ||
      worker.pendingPermissions !== 0 ||
      worker.pendingForms !== 0
    )
      return "Retained repair worker has active foreground or pending executable controls"
    const expectedTurnState = expectedOutcome === "interrupted" ? "interrupted" : "completed"
    if (
      worker.outcome !== expectedOutcome ||
      worker.turn?.state !== expectedTurnState ||
      worker.turn.inputID !== expectedInputID
    )
      return expectedOutcome === "interrupted"
        ? "Retained repair worker's exact interrupted input is no longer its current turn"
        : "Retained repair worker's accepted input is no longer its completed current turn"
    return undefined
  }
  retainedRepairBackgroundProblem(
    worker: HostSession | null | undefined,
    inputID: string | undefined,
  ) {
    if (!worker) return "Retained repair worker session is unavailable"
    const reason = this.backgroundBlockReason(worker)
    if (reason) return `${reason}; it must finish before the retained repair can continue`
    if (!inputID || worker.turn?.inputID !== inputID)
      return "Retained repair worker's current turn is not the repaired input"
    return undefined
  }
  parseTransitionPayload<T>(transition: { payload: string } | undefined): T | undefined {
    if (!transition) return undefined
    try {
      return JSON.parse(transition.payload) as T
    } catch {
      return undefined
    }
  }
  /** The latest retained repair, when it reuses exactly this attempt's session, workspace and route. */
  retainedRepairBinding(attempt: AttemptRow) {
    const repair = this.store.latestRetainedRepair<{
      operationID?: unknown
      attemptID?: unknown
      previousMessageID?: unknown
      nativeInputID?: unknown
      nativeAssignmentID?: unknown
      messageID?: unknown
      owner?: unknown
      sessionID?: unknown
      workspace?: unknown
      route?: unknown
      defect?: unknown
    }>(attempt.plan_id, attempt.task_id)
    if (
      !repair ||
      typeof repair.operationID !== "string" ||
      !repair.operationID ||
      typeof repair.previousMessageID !== "string" ||
      !repair.previousMessageID ||
      typeof repair.messageID !== "string" ||
      !repair.messageID ||
      typeof repair.owner !== "string" ||
      typeof repair.defect !== "string" ||
      repair.attemptID !== attempt.id ||
      repair.sessionID !== attempt.session_id ||
      repair.workspace !== attempt.workspace
    )
      return undefined
    const plan = this.store.plan(attempt.plan_id)
    if (!plan) return undefined
    const repairRoute = ModelPolicy.safeParse(
      retainedRepairModel(this.store, attempt, repair.operationID, repair.route),
    )
    const attemptRoute = this.retainedAttemptModel(plan, attempt)
    if (!repairRoute.success || !attemptRoute || !sameModelSnapshot(repairRoute.data, attemptRoute))
      return undefined
    return {
      operationID: repair.operationID,
      attemptID: attempt.id,
      previousMessageID: repair.previousMessageID,
      repairMessageID: repair.messageID,
      admissionInputID:
        typeof repair.nativeInputID === "string" ? repair.nativeInputID : repair.previousMessageID,
      admissionAssignmentID:
        typeof repair.nativeAssignmentID === "string"
          ? repair.nativeAssignmentID
          : repair.previousMessageID,
      owner: repair.owner,
      sessionID: attempt.session_id,
      workspace: attempt.workspace,
      route: repairRoute.data,
      defect: repair.defect,
    }
  }
  /** The resume that reserved the attempt's assigned message, past prompts the native guard refused. */
  private assignedContinuation(attempt: AttemptRow, repairMessageID: string) {
    let messageID = attempt.message_id
    const visited = new Set<string>()
    while (messageID !== repairMessageID && !visited.has(messageID)) {
      visited.add(messageID)
      const entry = this.store.activityEvents(attempt.plan_id, attempt.task_id, {
        events: ["ATTEMPT_RESUMED", "PROMPT_NOT_DISPATCHED"],
        payload: { attemptID: attempt.id, messageID },
        newest: true,
        limit: 1,
      })[0]
      const reserved = this.parseTransitionPayload<{
        previousMessageID?: unknown
        terminalInputID?: unknown
        terminalOutcome?: unknown
      }>(entry)
      if (!entry || typeof reserved?.previousMessageID !== "string") return undefined
      if (entry.event === "ATTEMPT_RESUMED") {
        const outcome = reserved.terminalOutcome
        return typeof reserved.terminalInputID === "string" &&
          (outcome === "interrupted" || outcome === "succeeded" || outcome === "failed")
          ? {
              previousMessageID: reserved.previousMessageID,
              nativeInputID: reserved.terminalInputID,
              terminalOutcome: outcome as NonNullable<RetainedRepairRecord["terminalOutcome"]>,
            }
          : undefined
      }
      messageID = reserved.previousMessageID
    }
    return messageID === repairMessageID ? "direct" : undefined
  }
  retainedRepairForAttempt(attempt: AttemptRow): RetainedRepairRecord | undefined {
    const binding = this.retainedRepairBinding(attempt)
    const continuation = binding && this.assignedContinuation(attempt, binding.repairMessageID)
    if (!binding || !continuation) return undefined
    const { admissionInputID, admissionAssignmentID } = binding
    return {
      ...binding,
      messageID: attempt.message_id,
      ...(continuation === "direct"
        ? {
            nativeInputID: admissionInputID,
            nativeAssignmentID: admissionAssignmentID,
            continued: false,
          }
        : {
            nativeInputID: continuation.nativeInputID,
            nativeAssignmentID: continuation.previousMessageID,
            continued: true,
            terminalOutcome: continuation.terminalOutcome,
          }),
    }
  }
  retainedRepairGeneration(planID: string, taskID?: string) {
    const repairForTask = (candidateTaskID: string) => {
      const repair = this.store.latestRetainedRepair<{
        operationID?: unknown
      }>(planID, candidateTaskID)
      // Once a repair supersedes acceptance evidence, keep that invalidation
      // across later attempts; only a newer repair creates a new generation.
      return typeof repair?.operationID === "string" ? repair.operationID : undefined
    }
    if (taskID !== undefined) return repairForTask(taskID)

    const plan = this.store.plan(planID)
    if (!plan) return undefined
    const input = PlanInput.parse(JSON.parse(plan.body))
    const nodes = this.store.nodes(planID)
    const generations = input.integrationOrder.flatMap((candidateTaskID) => {
      const node = nodes.find((candidate) => candidate.task_id === candidateTaskID)
      if (!node || !["accepted", "incorporated"].includes(node.state)) return []
      const attempt = this.store
        .attempts(planID)
        .filter((candidate) => candidate.task_id === candidateTaskID)
        .at(-1)
      if (!attempt || attempt.state !== "accepted" || attempt.artifact !== node.artifact) return []
      const operationID = repairForTask(candidateTaskID)
      return operationID ? [[candidateTaskID, operationID]] : []
    })
    return generations.length ? fingerprint({ planID, generations }) : undefined
  }
  /**
   * Revalidates the retained worker immediately before its repair prompt. `reserved` means only
   * another writer's reservation now overlaps (it may have been admitted during the native reads):
   * the repair waits for scope, as at queue time. `changed` means ownership or input moved.
   */
  async retainedRepairPromptCurrent(
    plan: PlanRow,
    attempt: AttemptRow,
    repair: RetainedRepairRecord,
  ): Promise<"current" | "changed" | "reserved"> {
    if (!(await this.retainedRepairWorkerCurrent(plan, attempt, repair))) return "changed"
    return this.preparationAllowed(attempt) ? "current" : "reserved"
  }
  private async retainedRepairWorkerCurrent(
    plan: PlanRow,
    attempt: AttemptRow,
    repair: RetainedRepairRecord,
  ) {
    const current = (expectedOwnerID?: string) => {
      const latestPlan = this.store.plan(plan.id)
      const latestAttempt = this.store.attempts(plan.id).find((item) => item.id === attempt.id)
      const latestNode = this.store.nodes(plan.id).find((item) => item.task_id === attempt.task_id)
      const latestRepair = this.retainedRepairForAttempt(attempt)
      return Boolean(
        ["running", "blocked"].includes(latestPlan?.state ?? "") &&
        (expectedOwnerID === undefined || latestPlan?.owner === expectedOwnerID) &&
        latestAttempt?.state === "preparing" &&
        latestAttempt.message_id === attempt.message_id &&
        latestAttempt.session_id === attempt.session_id &&
        latestAttempt.workspace === attempt.workspace &&
        latestNode?.state === (repair.continued ? "running" : "ready") &&
        latestRepair?.operationID === repair.operationID &&
        latestRepair?.messageID === repair.messageID &&
        latestRepair?.nativeInputID === repair.nativeInputID &&
        latestRepair?.continued === repair.continued,
      )
    }
    if (!this.host.waitForSession || !current()) return false
    const model = ModelPolicy.safeParse(repair.route)
    if (!model.success) return false
    await this.host.waitForSession(attempt.session_id)
    const currentPlan = this.store.plan(plan.id)
    if (!currentPlan || !current(currentPlan.owner)) return false
    // The live plan owner authorizes the prompt; repair.owner remains historical attribution.
    const owner = await this.host.session(currentPlan.owner)
    if (
      !this.validArchitect(owner) ||
      !currentRetainedRepairAuthorityMatches({
        callerID: currentPlan.owner,
        planOwnerID: currentPlan.owner,
        ownerSession: owner,
        projectID: this.projectID,
      }) ||
      !current(currentPlan.owner)
    )
      return false
    const observed = await this.host.session(attempt.session_id, { messages: true })
    const expectedInputID = repair.nativeInputID
    const expectedOutcome = repair.continued ? repair.terminalOutcome! : "succeeded"
    const backgroundProblem = this.retainedRepairBackgroundProblem(observed, expectedInputID)
    if (
      backgroundProblem ||
      this.retainedRepairWorkerProblem(
        plan,
        attempt,
        observed,
        expectedInputID,
        model.data,
        expectedOutcome,
      ) ||
      observed?.messages.some((message) => message.id === attempt.message_id) ||
      !observed ||
      !current(currentPlan.owner)
    )
      return false
    return true
  }
}
