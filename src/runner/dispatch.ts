import { existsSync } from "node:fs"
import { currentAgentID } from "../agents/names.ts"
import { TaskPersonaSchema } from "../personas/schema.ts"
import type { TaskSpec } from "../task.ts"
import type { ImplementorJudge, ImplementorDecision } from "./implementor-routing.ts"
import { reviewedParentForTask } from "./integration/stack-parent.ts"
import { reviewedParentBaseline } from "./integration/reviewed-parent.ts"
import { completionRole } from "./task-completion.ts"
import { messageID, isCommitID, sessionID, workspaceBaselinePaths } from "./runtime-helpers.ts"
import { finishWorktreeBranch } from "./plan-workspace/worktree-branch.ts"
import { taskPhaseAction } from "./lifecycle-machines.ts"
import { attemptPhase, taskPhase } from "./task-phase.ts"
import { isWorkerAgent, plannedWorkerAgent } from "./worker-agent.ts"
import type { WorkerAgent } from "./worker-agent.ts"
import {
  evaluatePrerequisiteIntegration,
  evaluateTaskPrerequisiteIntegration,
  type IntegrationDecision,
  type PrerequisiteIntegrationRow,
  type TaskPrerequisiteIntegrationRow,
} from "./prerequisite-proof.ts"
import { changedPaths, gitAsync, worktreeDirtyPaths } from "./artifacts.ts"
import { protectedPaths } from "./scope.ts"
import { hasStoredFallowConfig } from "../audit/fallow-gate.ts"
import { storedEvidence } from "./integration-proof.ts"
import type { ArtifactEvidenceLookup } from "./prerequisite-proof.ts"
import type { HostSession } from "./host.ts"
import { ModelPolicy, PlanInput } from "./schema.ts"
import type { PlanRow, NodeRow, AttemptRow } from "./store.ts"
import { resolveDispatchRoute, type DispatchRouteDecision } from "../models/dispatch-resolution.ts"
import {
  managedTaskPrerequisiteTarget,
  type ManagedTaskPrerequisiteTarget,
} from "./integration/task-prerequisites.ts"
import { projectTaskPrerequisiteIntegrationRows } from "./integration/task-prerequisite-rows.ts"
import { CodeReviewIntegrationTargetStore } from "../code-review/integrations/target-store.ts"
import { schedulingConflict } from "./scheduling-selection.ts"
import { attemptReservationYields } from "./attempt-reservations.ts"
import { resolveDispatchSource } from "./plan-workspace/dispatch-source.ts"
import type { AdmissionTurn } from "./capacity/runner-dispatch.ts"

import type { RuntimeCore } from "./runtime-core.ts"
import type { RuntimeJournal } from "./runtime-journal.ts"
import type { JournalDeps } from "./runtime-journal.ts"
import type { DelegatedAgentCapacity } from "./delegated-agent-capacity.ts"
import type { ModelMappingResolver } from "../models/mapping-resolver.ts"
import type { fallowConfigGate } from "../audit/fallow-gate.ts"
import { planIs } from "./identity-read.ts"

type PlanReservation = {
  shared: boolean
  scopes: string[]
  workspaceKey: string
  prTargetID?: string
}
type WorkerDispatchRoute = {
  selectedAgent: WorkerAgent
  persona: NonNullable<PlanInput["nodes"][number]["persona"]> | undefined
  routeDecision: DispatchRouteDecision | undefined
  model: ModelPolicy
}

/** What dispatch reads from the coordinator and its sibling modules; each call is a lazy arrow. */
export type DispatchDeps = {
  checkOpenTaskPR: (targetID: string) => Promise<void>
  delegatedAgentCapacity: DelegatedAgentCapacity
  modelMappingResolver: ModelMappingResolver
  fallowReviewEnabled: boolean
  fallowGate: () => ReturnType<typeof fallowConfigGate>
  advanceAttempt: (plan: PlanRow, attempt: AttemptRow, fence: number) => Promise<void>
  startupRecoveryAuthorization: JournalDeps["startupRecoveryAuthorization"]
  startupRecoveryAuthorityCurrent: JournalDeps["startupRecoveryAuthorityCurrent"]
  journal: {
    hold: RuntimeJournal["hold"]
    effect: RuntimeJournal["effect"]
    receipt: RuntimeJournal["receipt"]
    uncertain: RuntimeJournal["uncertain"]
  }
}

/**
 * Task dispatch: dependency integration proof, the route a task starts on, the capacity and
 * prompt admission checks, and usage observation. Moved out of `TaskRuntime` without rewriting;
 * the private aliases below keep the member bodies identical to what they were.
 */
export class Dispatch {
  implementorJudge?: ImplementorJudge
  private readonly delegatedAgentCapacity: DelegatedAgentCapacity
  private readonly modelMappingResolver: ModelMappingResolver
  private readonly fallowReviewEnabled: boolean
  private readonly fallowGate: DispatchDeps["fallowGate"]
  private readonly advanceAttempt: DispatchDeps["advanceAttempt"]
  private readonly startupRecoveryAuthorization: DispatchDeps["startupRecoveryAuthorization"]
  private readonly startupRecoveryAuthorityCurrent: DispatchDeps["startupRecoveryAuthorityCurrent"]
  private readonly hold: RuntimeJournal["hold"]
  private readonly effect: RuntimeJournal["effect"]
  private readonly receipt: RuntimeJournal["receipt"]
  private readonly uncertain: RuntimeJournal["uncertain"]

  constructor(
    private readonly core: RuntimeCore,
    private readonly deps: DispatchDeps,
  ) {
    this.delegatedAgentCapacity = deps.delegatedAgentCapacity
    this.modelMappingResolver = deps.modelMappingResolver
    this.fallowReviewEnabled = deps.fallowReviewEnabled
    this.fallowGate = () => deps.fallowGate()
    this.advanceAttempt = (...args) => deps.advanceAttempt(...args)
    this.startupRecoveryAuthorization = (...args) => deps.startupRecoveryAuthorization(...args)
    this.startupRecoveryAuthorityCurrent = (...args) =>
      deps.startupRecoveryAuthorityCurrent(...args)
    this.hold = (...args) => deps.journal.hold(...args)
    this.effect = (...args) => deps.journal.effect(...args)
    this.receipt = (...args) => deps.journal.receipt(...args)
    this.uncertain = (...args) => deps.journal.uncertain(...args)
  }

  private get store() {
    return this.core.store
  }

  private get host() {
    return this.core.host
  }

  private get owner() {
    return this.core.owner
  }

  private get directory() {
    return this.core.directory
  }

  private async dependencySource(plan: PlanRow, input: PlanInput, node: NodeRow): Promise<string> {
    const prerequisites = this.taskDependencyIDs(input, node)
    if (!prerequisites.length) return input.baseCommit
    const proof = await this.taskDependencyIntegration(plan, input, node)
    if (proof.status !== "ready") throw new Error(proof.reason)
    return proof.baseline
  }

  taskDependencyIDs(input: PlanInput, node: NodeRow): string[] {
    const dependencies = new Map<string, string[]>()
    for (const edge of input.dependencies) {
      const prerequisites = dependencies.get(edge.successor) ?? []
      prerequisites.push(edge.prerequisite)
      dependencies.set(edge.successor, prerequisites)
    }
    const ancestors = new Set<string>()
    const visit = (taskID: string) => {
      for (const prerequisite of dependencies.get(taskID) ?? []) {
        if (ancestors.has(prerequisite)) continue
        ancestors.add(prerequisite)
        visit(prerequisite)
      }
    }
    visit(node.task_id)
    const plannedNode = input.nodes.find((candidate) => candidate.taskID === node.task_id)
    if (plannedNode?.reviewedParentTaskID) ancestors.add(plannedNode.reviewedParentTaskID)
    const order = new Map(input.integrationOrder.map((taskID, index) => [taskID, index]))
    return [...ancestors].toSorted(
      (left, right) =>
        (order.get(left) ?? Number.MAX_SAFE_INTEGER) -
        (order.get(right) ?? Number.MAX_SAFE_INTEGER),
    )
  }

  /** Stored change identity for an artifact SHA, so proof survives a rewritten history. */
  private artifactEvidence: ArtifactEvidenceLookup = (artifact) =>
    this.store.repository.read((db) => storedEvidence(db, { artifact }))

  private async managedTaskDependencyProof(
    prerequisites: readonly string[],
    target: Extract<ManagedTaskPrerequisiteTarget, { status: "ready" }>,
    directory: string,
  ): Promise<IntegrationDecision> {
    const rows = projectTaskPrerequisiteIntegrationRows(this.store, prerequisites)
    return evaluateTaskPrerequisiteIntegration(
      directory,
      target.target.target.branch,
      prerequisites,
      rows,
      gitAsync,
      target.baseline,
      this.artifactEvidence,
      target.target.target.id,
      this.directory,
    )
  }

  private async legacyTaskDependencyProof(input: {
    plan: PlanRow
    prerequisites: readonly string[]
    candidateBaseline?: string
    capturedRows?: readonly TaskPrerequisiteIntegrationRow[]
    capturedBranch?: string
  }): Promise<IntegrationDecision> {
    const directory = this.store.planWorkspaceDirectory(input.plan.id)
    let branch: string
    try {
      branch = input.capturedBranch ?? (await gitAsync(directory, ["branch", "--show-current"]))
    } catch {
      return { status: "unknown", reason: "The integrated source branch could not be read." }
    }
    if (!branch)
      return {
        status: "waiting",
        reason: "Task source integration requires the reviewed branch.",
      }
    const rows = input.capturedRows
      ? input.capturedRows.filter(
          (row) => row.plan_id === input.plan.id && input.prerequisites.includes(row.task_id),
        )
      : this.store.taskPrerequisiteIntegrationRows(input.plan.id, [...input.prerequisites])
    return evaluateTaskPrerequisiteIntegration(
      directory,
      branch,
      input.prerequisites,
      rows,
      gitAsync,
      input.candidateBaseline,
      this.artifactEvidence,
      undefined,
      this.directory,
    )
  }

  async taskDependencyIntegration(
    plan: PlanRow,
    input: PlanInput,
    node: NodeRow,
    candidateBaseline?: string,
    capturedRows?: readonly TaskPrerequisiteIntegrationRow[],
    capturedBranch?: string,
  ): Promise<IntegrationDecision> {
    const prerequisites = this.taskDependencyIDs(input, node)
    if (!prerequisites.length)
      return {
        status: "ready",
        baseline: candidateBaseline ?? input.baseCommit,
      }
    const directory = this.store.planWorkspaceDirectory(plan.id)
    const plannedNode = input.nodes.find((candidate) => candidate.taskID === node.task_id)
    const reviewedParentID = reviewedParentForTask(input, node.task_id)
    if (reviewedParentID) {
      const decision = await reviewedParentBaseline({
        store: this.store,
        directory,
        projectID: this.core.projectID,
        planID: plan.id,
        childID: node.task_id,
        parentID: reviewedParentID,
        prerequisites,
        candidateBaseline,
        evidence: this.artifactEvidence,
        externalParent: Boolean(plannedNode?.reviewedParentTaskID),
      })
      if (decision) {
        this.observePrerequisites(plan.id, node.task_id, decision)
        return decision
      }
    }
    const target = await managedTaskPrerequisiteTarget({
      repository: this.store.repository,
      projectID: this.core.projectID,
      directory,
      prerequisiteTaskIDs: prerequisites,
      dependentTaskID: node.task_id,
      candidateBaseline,
    })
    const decision =
      target.status === "ready"
        ? await this.managedTaskDependencyProof(prerequisites, target, directory)
        : target.status === "legacy"
          ? await this.legacyTaskDependencyProof({
              plan,
              prerequisites,
              candidateBaseline,
              capturedRows,
              capturedBranch,
            })
          : target
    this.observePrerequisites(plan.id, node.task_id, decision)
    return decision
  }

  /** Keep the newest proof where the Tasks list can show it; an unknown proof is not a decision. */
  private observePrerequisites(planID: string, taskID: string, decision: IntegrationDecision) {
    if (decision.status === "unknown") return
    try {
      this.store.recordPrerequisiteObservation(planID, taskID, {
        decision: decision.status,
        reason: decision.status === "waiting" ? decision.reason : null,
      })
    } catch {
      // The proof drives dispatch; the list reads what was recorded and the next tick records again.
    }
  }

  async integratedPrerequisiteBaseline(
    prerequisites: string[],
    candidateBaseline?: string,
    directory = this.directory,
  ): Promise<string | undefined> {
    if (!prerequisites.length || new Set(prerequisites).size !== prerequisites.length)
      return undefined

    const rows = this.store.atomic((db) => {
      const result: PrerequisiteIntegrationRow[] = []
      // Bound each query to one hundred plans while reading the latest acceptance
      // and combined-integration transitions from one SQLite snapshot.
      for (let offset = 0; offset < prerequisites.length; offset += 100) {
        const batch = prerequisites.slice(offset, offset + 100)
        const placeholders = batch.map(() => "?").join(",")
        result.push(
          ...db
            .query<PrerequisiteIntegrationRow, string[]>(
              `SELECT p.id AS plan_id,p.project_directory,p.state,p.artifact,
                      accepted.id AS accepted_id,accepted.version AS accepted_version,
                      accepted.payload AS accepted_payload,
                      integration.id AS integration_id,integration.version AS integration_version,
                      integration.payload AS integration_payload,
                      -- Lifecycle labels can be stale; a cancellation invalidates
                      -- older acceptance until a new acceptance/integration pair.
                      (SELECT t.id FROM runner_transitions t
                       WHERE ${planIs(db, "runner_transitions", "t", "p.id")} AND t.task_id IS NULL AND t.event='CANCEL_REQUESTED'
                       ORDER BY t.id DESC LIMIT 1) AS invalidation_id
               FROM runner_plans p
               LEFT JOIN runner_transitions accepted
                 ON accepted.id=(
                   SELECT t.id FROM runner_transitions t
                   WHERE ${planIs(db, "runner_transitions", "t", "p.id")} AND t.task_id IS NULL AND t.event='PLAN_ACCEPTED'
                   ORDER BY t.id DESC LIMIT 1
                 )
               LEFT JOIN runner_transitions integration
                 ON integration.id=(
                   SELECT t.id FROM runner_transitions t
                   WHERE ${planIs(db, "runner_transitions", "t", "p.id")} AND t.task_id IS NULL AND t.event='INTEGRATION_RECORDED'
                   ORDER BY t.id DESC LIMIT 1
                 )
               WHERE p.project_directory=? AND p.id IN (${placeholders})
               ORDER BY p.id`,
            )
            .all(this.directory, ...batch),
        )
      }
      return result
    })
    return evaluatePrerequisiteIntegration(
      directory,
      prerequisites,
      rows,
      gitAsync,
      candidateBaseline,
      this.artifactEvidence,
      undefined,
      this.directory,
    )
  }

  private async sourceForAttempt(
    plan: PlanRow,
    node: NodeRow,
    attempts: AttemptRow[],
    attemptID: string,
    taskID: string,
    input: PlanInput,
    previousBase: string | undefined,
  ) {
    if (JSON.parse(plan.body).workspaceMode === undefined && attempts.length)
      input.workspaceMode = this.store.isPlanHomeWorkspace(plan.id, attempts.at(-1)!.workspace)
        ? "shared"
        : "isolated"
    // Only a shared attempt runs in the plan home, so only it needs that checkout as recorded.
    const home =
      input.workspaceMode === "shared"
        ? await this.core.observePlanWorkspace(plan.body, plan.id)
        : undefined
    const targets = new CodeReviewIntegrationTargetStore(this.store.repository)
    let selectedTarget = targets.targetForTask(taskID)
    if (selectedTarget?.target.repository && selectedTarget.target.pullRequest?.number) {
      await this.deps.checkOpenTaskPR(selectedTarget.target.id)
      selectedTarget = targets.targetForTask(taskID)
    }
    const source = await resolveDispatchSource({
      input,
      attemptID,
      worktreeRoot: this.directory,
      projectID: this.core.projectID,
      home,
      selectedTarget,
      taskPrerequisites: this.taskDependencyIDs(input, node),
      previousBase,
      dependencySource: () => this.dependencySource(plan, input, node),
      verifyTaskDependencies: (baseline) =>
        this.taskDependencyIntegration(plan, input, node, baseline),
    })
    return { ...source, workspaceKey: this.store.planWorkspaceKey(plan.id) }
  }

  private planReservation(attempt: AttemptRow): PlanReservation {
    return {
      shared: this.store.isPlanHomeWorkspace(attempt.plan_id, attempt.workspace),
      scopes: this.store.effectiveReservationScope(attempt.task_id),
      workspaceKey: this.store.planWorkspaceKey(attempt.plan_id),
      prTargetID: this.store.prTargetID(attempt.task_id),
    }
  }

  private hasConflictingAdoption(candidate: PlanReservation): boolean {
    return this.store.activeAdoptions().some((adoption) =>
      schedulingConflict(candidate, {
        shared: false,
        scopes: this.store.effectiveReservationScope(adoption.task_id),
        workspaceKey: this.store.planWorkspaceKey(adoption.plan_id),
        prTargetID: this.store.prTargetID(adoption.task_id),
      }),
    )
  }

  private hasConflictingProjectAttempt(candidate: PlanReservation, attempt: AttemptRow): boolean {
    return this.store.activeProjectAttempts().some((other) => {
      if (other.id === attempt.id || !["preparing", "running", "verifying"].includes(other.state))
        return false
      if (attemptReservationYields(this.store, other, attempt)) return false
      return schedulingConflict(candidate, this.planReservation(other))
    })
  }

  async dispatch(
    plan: PlanRow,
    node: NodeRow,
    fence: number,
    admissionRequestID: string,
    turn?: AdmissionTurn,
  ) {
    // Work queued before the project had a config (or before this rule) must not dead-end: the
    // plan's Architect gets the same actionable refusal through the hold path, and the tick
    // releases the hold once a config exists.
    const refused =
      !this.fallowReviewEnabled || hasStoredFallowConfig(this.store.repository)
        ? undefined
        : await this.fallowGate()
    if (refused) {
      this.hold(plan, `FALLOW_CONFIG_REQUIRED: ${refused.missing} ${refused.guidance}`)
      return
    }
    const task = this.store.repository.get(node.task_id)!
    const attempts = this.store.attempts(plan.id).filter((a) => a.task_id === task.id)
    const first = attempts[0]
    const audit = this.store.exactContentConflicts([task.id])
    if (audit.findings.length) {
      this.hold(plan, "Overlap audit changed before dispatch")
      return
    }
    const input = PlanInput.parse(JSON.parse(plan.body))
    const workerRoute = await this.workerDispatchRoute(plan, task, input, fence)
    if (!workerRoute) return
    const { selectedAgent, persona, routeDecision, model } = workerRoute
    const id = crypto.randomUUID()
    // Isolated work inherits its dependency artifacts. A new shared node
    // starts at the actual reviewed checkout, so intervening integrated repairs
    // are input, not attributed to that worker's write scope.
    const retryRequest = this.store.latestTransition<{
      attemptID?: string
      selectedBaseline?: string | null
    }>(plan.id, task.id, "RETRY_REQUESTED")
    const selectedBaseline =
      retryRequest && retryRequest.attemptID === attempts.at(-1)?.id
        ? retryRequest.selectedBaseline
        : null
    const previousBase = selectedBaseline ?? attempts.at(-1)?.artifact ?? undefined
    const { base, workspace, workspaceKey } = await this.sourceForAttempt(
      plan,
      node,
      attempts,
      id,
      task.id,
      input,
      previousBase,
    )
    const text = JSON.stringify({
      taskID: task.id,
      revision: task.revision,
      specification: task.proposal,
      source: base,
      previousAttempt: first
        ? { id: attempts.at(-1)!.id, evidence: this.store.detail(plan.id).evidence }
        : null,
    })
    // The workspace as it stands before this attempt starts: files already dirty here belong to
    // the workspace, not to the worker. Completion attests them automatically instead of making
    // the worker account for another role's edits.
    const baselinePaths = existsSync(workspace) ? await worktreeDirtyPaths(workspace) : []
    const policy = {
      agent: selectedAgent,
      ...(this.host.completionInput
        ? {
            completionTool: completionRole(selectedAgent).tool,
            inlineChecks: true,
            commitHandoff: true,
            completionFailureLimit: this.core.completionFailureLimit?.(selectedAgent) ?? 5,
          }
        : {}),
      workspaceMode: input.workspaceMode,
      ...(baselinePaths.length ? { workspaceBaseline: { paths: baselinePaths } } : {}),
      model,
      ...(routeDecision ? { routeDecision } : {}),
      ...(persona ? { persona } : {}),
      source: base,
      context: text,
      packet: {
        recipe: "task-tool/1",
        taskID: task.id,
        tool: "lz-get-task",
      },
      budget: null,
      repairAttempt: this.store.atomic(
        (db) =>
          db
            .query<{ event: string }, [string, string]>(
              `SELECT event FROM runner_transitions
               WHERE ${planIs(db, "runner_transitions")} AND task_id=?
                 AND json_extract(payload,'$.to')='ready'
               ORDER BY id DESC LIMIT 1`,
            )
            .get(plan.id, task.id)?.event === "REPAIR",
      ),
      toolPolicy: "inherit host/user/project; delegation forbidden",
      costEstimate: { status: "unavailable", currency: "USD", kind: "equivalent-api" },
    }
    let attempt!: AttemptRow
    await turn?.ready
    await this.validateFirstSharedStart(plan, input, first, base)
    const admitted = this.store.fencedAtomic(this.owner, fence, (db) => {
      const current = this.store.plan(plan.id)
      const currentNode = this.store
        .nodes(plan.id)
        .find((candidate) => candidate.task_id === node.task_id)
      const currentPhase = taskPhase(db, node.task_id)
      if (
        !current ||
        current.state !== "running" ||
        this.store.effectiveDispatchPause(plan.id) !== undefined ||
        current.revision !== plan.revision ||
        current.body !== plan.body ||
        taskPhaseAction(currentPhase?.phase) !== "admitWorker" ||
        currentNode?.state !== node.state
      )
        return "stale" as const
      if (
        this.hasConflictingAdoption({
          shared: input.workspaceMode === "shared",
          scopes: this.store.effectiveReservationScope(task.id),
          workspaceKey,
          prTargetID: this.store.prTargetID(task.id),
        })
      )
        throw new Error("A pending descendant adoption reserves this task's scope")
      if (!this.delegatedAgentCapacity.admitRunnerInTransaction(db, admissionRequestID, id))
        return "waiting" as const
      if (node.state === "queued") this.store.move(plan.id, task.id, "READY")
      this.store.move(plan.id, task.id, "DISPATCH")
      db.query(
        "INSERT INTO runner_attempts(id,plan_id,task_id,number,session_id,message_id,workspace,base_commit,policy,state,started_at) VALUES(?,?,?,?,?,?,?,?,?,'preparing',?)",
      ).run(
        id,
        plan.id,
        task.id,
        attempts.length + 1,
        sessionID(),
        messageID(),
        workspace,
        base,
        JSON.stringify(policy),
        this.core.now(),
      )
      attempt = this.store.attempts(plan.id).find((a) => a.id === id)!
      return "admitted" as const
    })
    turn?.done()
    if (admitted !== "admitted") {
      if (admitted === "stale")
        await this.delegatedAgentCapacity.cancelRunnerRequest(admissionRequestID)
      return admitted
    }
    const admissionPlan = this.store.plan(plan.id)!
    const admissionOwner = admissionPlan.owner
    this.store.record(plan.id, task.id, "CONTEXT_RESOLVED", {
      attemptID: id,
      packet: policy.packet,
      ...(persona ? { persona } : {}),
    })
    if (
      input.workspaceMode === "isolated" &&
      !(await this.createAttemptWorktree(attempt, input.startBranch, admissionOwner, fence))
    )
      return "admitted"
    if (this.isAdmissionOwner(plan.id, admissionOwner))
      await this.advanceAttempt(plan, attempt, fence)
    return "admitted"
  }

  private async validateFirstSharedStart(
    plan: PlanRow,
    input: PlanInput,
    first: AttemptRow | undefined,
    base: string,
  ) {
    if (first || input.workspaceMode !== "shared" || input.home?.sourceMode !== "confirmed-root")
      return
    // A pinned base alone doesn't pin the live checkout in which a shared worker runs.
    const home = await this.core.observePlanWorkspace(plan.body)
    if (home.head !== input.home.sourceHead || base !== home.head)
      throw new Error(
        "The shared checkout or dispatch source no longer matches the confirmed Start baseline. Restore the selected source before resuming, or cancel and replan.",
      )
  }

  private isAdmissionOwner(planID: string, admissionOwner: string) {
    const current = this.store.plan(planID)
    return current?.state === "running" && current.owner === admissionOwner
  }

  private async createAttemptWorktree(
    attempt: AttemptRow,
    startBranch: string | undefined,
    admissionOwner: string,
    fence: number,
  ) {
    const { id, plan_id: planID, task_id: taskID, workspace, base_commit: base } = attempt
    const branchName = startBranch ? `${startBranch}-${id}` : undefined
    const worktreeIntent = { workspace, base, ...(branchName ? { branchName } : {}) }
    const effect = this.effect(planID, taskID, id, "worktree", worktreeIntent, fence)
    try {
      const actual = await this.host.worktree({ directory: workspace, base })
      if ((await gitAsync(actual, ["rev-parse", "HEAD"])) !== base)
        throw new Error("Host worktree did not use the admitted starting revision")
      await finishWorktreeBranch(actual, base, branchName, () =>
        this.store.fenced(
          this.owner,
          fence,
          () =>
            this.isAdmissionOwner(planID, admissionOwner) &&
            this.store.attempts(planID).find((candidate) => candidate.id === id)?.state ===
              "preparing",
        ),
      )
      this.store.fenced(this.owner, fence, (db) =>
        db.query("UPDATE runner_attempts SET workspace=? WHERE id=?").run(actual, id),
      )
      attempt.workspace = actual
      this.receipt(effect, { ...worktreeIntent, workspace: actual }, fence)
      return true
    } catch (error) {
      this.uncertain(effect, error, fence)
      return false
    }
  }
  /** Resumes must obey the same checkout/scope admission as fresh dispatch. */
  preparationAllowed(attempt: AttemptRow) {
    const candidate = this.planReservation(attempt)
    return (
      !this.hasConflictingAdoption(candidate) &&
      !this.hasConflictingProjectAttempt(candidate, attempt)
    )
  }

  async promptAdmissionAllowed(planID: string, attempt: AttemptRow) {
    const plan = this.store.plan(planID)
    const currentAttempt = this.store
      .attempts(planID)
      .find((candidate) => candidate.id === attempt.id)
    if (
      plan?.state !== "running" ||
      currentAttempt?.state !== "preparing" ||
      currentAttempt.message_id !== attempt.message_id ||
      currentAttempt.session_id !== attempt.session_id ||
      attemptPhase(this.store, currentAttempt) !== "assigned" ||
      !this.preparationAllowed(currentAttempt)
    ) {
      if (currentAttempt)
        await this.delegatedAgentCapacity.cancelRunnerAttemptQueue(currentAttempt.id)
      return false
    }
    const recovery = this.startupRecoveryAuthorization(plan, currentAttempt)
    if (recovery && !this.startupRecoveryAuthorityCurrent(plan, currentAttempt, recovery))
      return false

    const input = PlanInput.parse(JSON.parse(plan.body))
    const taskNode = this.store
      .nodes(planID)
      .find((node) => node.task_id === currentAttempt.task_id)
    if (!taskNode) return false
    const taskPrerequisites = this.taskDependencyIDs(input, taskNode)
    if (taskPrerequisites.length) {
      const proof = await this.taskDependencyIntegration(
        plan,
        input,
        taskNode,
        currentAttempt.base_commit,
      )
      if (proof.status !== "ready" || proof.baseline !== currentAttempt.base_commit) return false
      try {
        const treeHead = await gitAsync(currentAttempt.workspace, ["rev-parse", "HEAD"])
        if (!isCommitID(treeHead) || !isCommitID(currentAttempt.base_commit)) return false
        await gitAsync(currentAttempt.workspace, [
          "merge-base",
          "--is-ancestor",
          currentAttempt.base_commit,
          treeHead,
        ])
        const baselinePaths = new Set(workspaceBaselinePaths(currentAttempt))
        const taskChanges = (
          await changedPaths(currentAttempt.workspace, currentAttempt.base_commit)
        ).filter((path) => !baselinePaths.has(path))
        const inputLineage = new Set([currentAttempt.message_id])
        let inputID = currentAttempt.message_id
        const resumes = this.store.atomic((db) =>
          db
            .query<{ payload: string }, [string, string]>(
              `SELECT payload FROM runner_transitions
               WHERE ${planIs(db, "runner_transitions")} AND task_id=?
                 AND event IN ('ATTEMPT_RESUMED','RETAINED_REPAIR_REQUESTED') ORDER BY id DESC`,
            )
            .all(planID, currentAttempt.task_id),
        )
        for (const { payload } of resumes) {
          const resume = JSON.parse(payload) as {
            attemptID?: unknown
            messageID?: unknown
            previousMessageID?: unknown
          }
          if (resume.attemptID !== currentAttempt.id || resume.messageID !== inputID) continue
          if (
            typeof resume.previousMessageID !== "string" ||
            inputLineage.has(resume.previousMessageID)
          )
            break
          inputID = resume.previousMessageID
          inputLineage.add(inputID)
        }
        const admittedPrompt = this.store.effects(planID).some((effect) => {
          if (
            effect.attempt_id !== currentAttempt.id ||
            effect.kind !== "prompt" ||
            effect.state !== "completed"
          )
            return false
          const payload = JSON.parse(effect.payload) as {
            sessionID?: unknown
            workspace?: unknown
            messageID?: unknown
          }
          return (
            payload.sessionID === currentAttempt.session_id &&
            payload.workspace === currentAttempt.workspace &&
            typeof payload.messageID === "string" &&
            inputLineage.has(payload.messageID)
          )
        })
        if ((treeHead !== currentAttempt.base_commit || taskChanges.length > 0) && !admittedPrompt)
          return false
        if (
          protectedPaths(taskChanges, this.store.effectiveScope(currentAttempt.task_id)).length >
            0 ||
          (await gitAsync(currentAttempt.workspace, ["ls-files", "-u", "-z"]))
        )
          return false
      } catch {
        return false
      }
    }

    const prerequisites = input.afterPlans ?? []
    if (!prerequisites.length)
      return this.delegatedAgentCapacity.admitRunnerAttempt(
        {
          planID,
          taskID: currentAttempt.task_id,
          attemptNumber: currentAttempt.number,
        },
        currentAttempt.id,
      )

    try {
      // The reservation base is immutable prerequisite proof. A later HEAD is
      // acceptable only as scoped progress from a prompt already admitted to this attempt.
      const baseline = currentAttempt.base_commit
      const head = await gitAsync(currentAttempt.workspace, ["rev-parse", "HEAD"])
      if (!isCommitID(baseline) || !isCommitID(head)) return false
      const retainedPrompt = this.store.effects(planID).some((effect) => {
        if (
          effect.attempt_id !== currentAttempt.id ||
          effect.kind !== "prompt" ||
          effect.state !== "completed"
        )
          return false
        const payload = JSON.parse(effect.payload) as {
          sessionID?: unknown
          workspace?: unknown
          messageID?: unknown
        }
        return (
          payload.sessionID === currentAttempt.session_id &&
          payload.workspace === currentAttempt.workspace &&
          typeof payload.messageID === "string"
        )
      })
      const changed = await changedPaths(currentAttempt.workspace, baseline)
      if ((head !== baseline || changed.length > 0) && !retainedPrompt) return false
      await gitAsync(currentAttempt.workspace, ["merge-base", "--is-ancestor", baseline, head])
      if (await gitAsync(currentAttempt.workspace, ["ls-files", "-u", "-z"])) return false
      if (protectedPaths(changed, this.store.effectiveScope(currentAttempt.task_id)).length)
        return false
      const eligible =
        (await this.integratedPrerequisiteBaseline(
          prerequisites,
          baseline,
          this.store.planWorkspaceDirectory(planID),
        )) === baseline
      return (
        eligible &&
        this.delegatedAgentCapacity.admitRunnerAttempt(
          {
            planID,
            taskID: currentAttempt.task_id,
            attemptNumber: currentAttempt.number,
          },
          currentAttempt.id,
        )
      )
    } catch {
      return false
    }
  }

  observeUsage(attempt: AttemptRow, session: HostSession, fence: number) {
    if (session.staleActive)
      this.store.fenced(this.owner, fence, () =>
        this.store.recordOnce(attempt.plan_id, attempt.task_id, "HOST_ACTIVE_STALE", {
          attemptID: attempt.id,
          sessionID: session.id,
          cause: session.staleActive!.cause,
        }),
      )
    this.store.fenced(this.owner, fence, (db) =>
      db
        .query(
          `UPDATE runner_attempts SET
          token_count=CASE WHEN ? IS NULL THEN token_count ELSE MAX(COALESCE(token_count,?),?) END,
          cost=CASE WHEN ? IS NULL THEN cost ELSE MAX(COALESCE(cost,?),?) END,
          tool_count=MAX(tool_count,?) WHERE id=?`,
        )
        .run(
          session.tokens,
          session.tokens,
          session.tokens,
          session.cost,
          session.cost,
          session.cost,
          session.tools,
          attempt.id,
        ),
    )
  }

  canRouteImplementor(agent: string, taskID: string): boolean {
    return (
      currentAgentID(agent) === "implementor" &&
      !!this.implementorJudge &&
      TaskPersonaSchema.options.some(
        (persona) => this.modelMappingResolver.resolve({ persona, taskID }).status === "assigned",
      )
    )
  }

  private async inferredPersona(plan: PlanRow, task: TaskSpec, fence: number) {
    const event = "IMPLEMENTOR_SPECIALTY_DECIDED"
    const previous = this.store.latestTransition<
      ImplementorDecision & { revision: number; retryAt?: number }
    >(plan.id, task.id, event)
    if (
      previous?.revision === task.revision &&
      (previous.reason !== "unavailable" || (previous.retryAt ?? 0) > Date.now())
    )
      return previous.persona
    let decision: ImplementorDecision
    try {
      decision = await this.implementorJudge!(task.proposal)
    } catch {
      decision = { persona: null, reason: "unavailable" }
    }
    this.store.fencedAtomic(this.owner, fence, () =>
      this.store.recordOnce(plan.id, task.id, event, {
        ...decision,
        revision: task.revision,
        ...(decision.reason === "unavailable" && { retryAt: Date.now() + 300_000 }),
      }),
    )
    return decision.persona
  }

  private async workerDispatchRoute(
    plan: PlanRow,
    task: TaskSpec,
    input: PlanInput,
    fence: number,
  ): Promise<WorkerDispatchRoute | undefined> {
    const taskID = task.id
    const node = input.nodes.find((candidate) => candidate.taskID === taskID)!
    const selectedAgent = plannedWorkerAgent(input, node)
    if (!(await this.selectedAgentAvailable(plan, selectedAgent))) return undefined
    const configuredAgent = await this.currentAgentRoute(plan, selectedAgent, input.workerModel)
    if (configuredAgent === undefined) return undefined
    let persona = node.persona
    if (!persona && !input.workerModel && this.canRouteImplementor(selectedAgent, taskID)) {
      const inferred = await this.inferredPersona(plan, task, fence)
      if (
        inferred &&
        this.modelMappingResolver.resolve({ persona: inferred, taskID }).status === "assigned"
      )
        persona = inferred
    }
    const routeDecision = this.workerRouteDecision(
      input,
      taskID,
      persona,
      selectedAgent,
      configuredAgent,
    )
    if (routeDecision?.status === "unavailable") {
      this.hold(
        plan,
        `No native worker route is available for the ${persona} persona using agent "${selectedAgent}"`,
      )
      return undefined
    }
    const model = this.workerRouteModel(input.workerModel, configuredAgent, routeDecision)
    if (!model) {
      this.hold(
        plan,
        `Select a native model for worker agent "${selectedAgent}" or set an explicit plan workerModel`,
      )
      return undefined
    }
    return { selectedAgent, persona, routeDecision, model }
  }

  private workerRouteDecision(
    input: PlanInput,
    taskID: string,
    persona: NonNullable<PlanInput["nodes"][number]["persona"]> | undefined,
    selectedAgent: WorkerAgent,
    configuredAgent: ModelPolicy | null,
  ): DispatchRouteDecision | undefined {
    return persona
      ? this.resolveTaskDispatchRoute(input, taskID, persona, selectedAgent, configuredAgent)
      : undefined
  }

  private workerRouteModel(
    override: PlanInput["workerModel"],
    configuredAgent: ModelPolicy | null,
    decision: DispatchRouteDecision | undefined,
  ): ModelPolicy | null {
    if (decision?.status === "resolved") return decision.route
    return override ?? configuredAgent
  }

  private async selectedAgentAvailable(
    plan: PlanRow,
    selectedAgent: WorkerAgent,
  ): Promise<boolean> {
    if (!this.host.workerAgentDefinition) {
      if (isWorkerAgent(selectedAgent)) return true
      this.hold(
        plan,
        `Native worker agent discovery is unavailable for "${selectedAgent}"; no custom agent was started.`,
      )
      return false
    }
    try {
      await this.host.workerAgentDefinition(selectedAgent)
      return true
    } catch (error) {
      this.hold(
        plan,
        error instanceof Error
          ? error.message
          : `Native worker agent "${selectedAgent}" could not be resolved: ${String(error)}`,
      )
      return false
    }
  }

  private async currentAgentRoute(
    plan: PlanRow,
    selectedAgent: WorkerAgent,
    override: PlanInput["workerModel"],
  ): Promise<ModelPolicy | null | undefined> {
    if (override) return null
    try {
      return (await this.host.workerModel?.(selectedAgent)) ?? null
    } catch (error) {
      this.hold(
        plan,
        `Could not read the current native route for worker agent "${selectedAgent}": ${error instanceof Error ? error.message : String(error)}`,
      )
      return undefined
    }
  }

  resolveTaskDispatchRoute(
    proposal: PlanInput,
    taskID: string,
    persona: NonNullable<PlanInput["nodes"][number]["persona"]>,
    selectedAgent: string,
    configuredAgent: NonNullable<PlanInput["workerModel"]> | null,
  ): DispatchRouteDecision {
    return resolveDispatchRoute({
      schemaVersion: 1,
      persona,
      projectDirectory: this.directory,
      taskID,
      explicitOverride: proposal.workerModel
        ? { source: "explicit-plan-selection", route: proposal.workerModel }
        : null,
      mappingResolution: {
        source: "model-mapping-resolver",
        resolution: this.modelMappingResolver.resolve({ persona, taskID }),
      },
      configuredAgent: {
        source: "native-agent-selection",
        agentID: selectedAgent,
        route: proposal.workerModel ? null : configuredAgent,
      },
    })
  }
}
