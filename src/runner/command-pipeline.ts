import { holdFamily } from "./hold-actions.ts"
import { realpathSync } from "node:fs"
import { matchesAttemptWorkerAgent } from "./worker-agent.ts"
import { nativeSessionHasActivity } from "./host.ts"
import { taskPhase } from "./task-phase.ts"
import type { Database } from "bun:sqlite"
import {
  changeDispatchPause,
  changeSchedule,
  recordIntegration,
  recordIntegrationTarget,
} from "./plan-control.ts"
import { GitObservations } from "./git-observations.ts"
import type {
  CommandContext,
  RetainedRepairSeed,
  RetainedVerificationSeed,
} from "./runtime-helpers.ts"
import { plannedWorkerAgent } from "./worker-agent.ts"
import { changePlanModel } from "./plan-model-change.ts"
import {
  baseReachable,
  proofForArtifact,
  type BaseReach,
  type IntegrationProof,
} from "./integration-proof.ts"
import { knownTree } from "./identity-store.ts"
import {
  prepareManagedTargetIntegration,
  type ManagedTargetIntegration,
} from "./integration/target.ts"
import { localTargetRef, resolveLocalTargetHead } from "./integration/target-ref.ts"
import {
  preflightMergedDelivery,
  type MergedDeliveryEvidence,
} from "./integration/merged-delivery.ts"
import type { observePullRequest } from "./stack-watch/host.ts"
import {
  CodeReviewIntegrationTargetStore,
  enrolledPullRequest,
} from "../code-review/integrations/target-store.ts"
import type { HostSession } from "./host.ts"
import { CommandInput, PlanInput, type ModelPolicy } from "./schema.ts"
import { enrollmentBaseHead, enrollmentRepository } from "./integration/target-enrollment.ts"
import type { CommandInput as PlanCommand } from "./schema.ts"
import {
  PlanMovedDuringCommand,
  planCommandProblem,
  withoutLegacyVersion,
} from "./plan-commands.ts"
import type { PlanRow } from "./store.ts"
import type { ArchitectOwnership } from "./architect-ownership.ts"
import type { ArchitectSources } from "./architect-sources.ts"
import type { CleanupAudit } from "./cleanup-audit.ts"
import type { ContinuationPreparation } from "./continuation-preparation.ts"
import type { StartupSettlement } from "./startup-settlement.ts"
import type { AdoptionPreparation } from "./adoption-preparation.ts"
import type { RetainedRepairPreparation } from "./retained-repair-preparation.ts"
import type { RetainedVerificationPreparation } from "./retained-verification-preparation.ts"
import type { RetainedRepairRecords } from "./retained-repair-records.ts"
import type { CommandsControl } from "./commands-control.ts"
import type { CommandsScope } from "./commands-scope.ts"
import type { CommandsRetained } from "./commands-retained.ts"
import type { CommandsRecovery } from "./commands-recovery.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import {
  prepareMergedCloseoutReview,
  prepareReviewLanding,
  type MergedCloseoutReview,
  type ReviewLanding,
} from "./integration-review/gate.ts"

/** What `CommandPipeline` reads from the coordinator and its sibling modules; calls are lazy arrows. */
export type CommandPipelineDeps = {
  observePullRequest: typeof observePullRequest
  checkOpenTaskPR: (targetID: string, allowVerifiedMergedDelivery?: boolean) => Promise<void>
  ensureArchitectOwner: ArchitectOwnership["ensureArchitectOwner"]
  assertSchedulerActive: ArchitectSources["assertSchedulerActive"]
  cleanupAuditDiagnostics: CleanupAudit["cleanupAuditDiagnostics"]
  assertCombinedVerificationResume: ContinuationPreparation["assertCombinedVerificationResume"]
  prepareResumeContinuation: ContinuationPreparation["prepareResumeContinuation"]
  prepareStartupSettlement: StartupSettlement["prepareStartupSettlement"]
  prepareAdoption: AdoptionPreparation["prepareAdoption"]
  prepareRetainedRepair: RetainedRepairPreparation["prepareRetainedRepair"]
  prepareReviewInputReconciliation: RetainedRepairPreparation["prepareReviewInputReconciliation"]
  prepareRetainedVerification: RetainedVerificationPreparation["prepareRetainedVerification"]
  observeRetainedRepairCandidate: RetainedVerificationPreparation["observeRetainedRepairCandidate"]
  retainedRepairBackgroundProblem: RetainedRepairRecords["retainedRepairBackgroundProblem"]
  retainedRepairObservation: RetainedRepairRecords["retainedRepairObservation"]
  retainedRepairWorkerProblem: RetainedRepairRecords["retainedRepairWorkerProblem"]
  commandRun: CommandsControl["commandRun"]
  commandCancel: CommandsControl["commandCancel"]
  commandReassign: CommandsControl["commandReassign"]
  commandTakeoverSubmit: CommandsControl["commandTakeoverSubmit"]
  commandAmendScope: CommandsScope["commandAmendScope"]
  commandSendBackDivergence: CommandsScope["commandSendBackDivergence"]
  divergenceHold: CommandsScope["divergenceHold"]
  commandAdoptDescendant: CommandsRetained["commandAdoptDescendant"]
  commandVerifyRetained: CommandsRetained["commandVerifyRetained"]
  commandSettleStartup: CommandsRetained["commandSettleStartup"]
  commandRequestChanges: CommandsRetained["commandRequestChanges"]
  commandRetainedRepair: CommandsRetained["commandRetainedRepair"]
  commandReconcile: CommandsRecovery["commandReconcile"]
  commandResumeOrRetry: CommandsRecovery["commandResumeOrRetry"]
  validArchitect: ArchitectOwnership["validArchitect"]
  requestTick: () => Promise<void>
  wakeScheduler: ((delayMs?: number) => void) | undefined
}

/**
 * The command pipeline: admission, async preparation outside the transaction, the plan-moved retry,
 * and one `store.command` transaction that applies the action through its handler. Moved out of
 * `TaskRuntime` without rewriting; the private aliases below keep the member bodies identical to what
 * they were.
 */
export class CommandPipeline {
  private readonly ensureArchitectOwner: CommandPipelineDeps["ensureArchitectOwner"]
  private readonly assertSchedulerActive: CommandPipelineDeps["assertSchedulerActive"]
  private readonly cleanupAuditDiagnostics: CommandPipelineDeps["cleanupAuditDiagnostics"]
  private readonly assertCombinedVerificationResume: CommandPipelineDeps["assertCombinedVerificationResume"]
  private readonly prepareResumeContinuation: CommandPipelineDeps["prepareResumeContinuation"]
  private readonly prepareStartupSettlement: CommandPipelineDeps["prepareStartupSettlement"]
  private readonly prepareAdoption: CommandPipelineDeps["prepareAdoption"]
  private readonly prepareRetainedRepair: CommandPipelineDeps["prepareRetainedRepair"]
  private readonly prepareReviewInputReconciliation: CommandPipelineDeps["prepareReviewInputReconciliation"]
  private readonly prepareRetainedVerification: CommandPipelineDeps["prepareRetainedVerification"]
  private readonly observeRetainedRepairCandidate: CommandPipelineDeps["observeRetainedRepairCandidate"]
  private readonly retainedRepairBackgroundProblem: CommandPipelineDeps["retainedRepairBackgroundProblem"]
  private readonly retainedRepairObservation: CommandPipelineDeps["retainedRepairObservation"]
  private readonly retainedRepairWorkerProblem: CommandPipelineDeps["retainedRepairWorkerProblem"]
  private readonly commandRun: CommandPipelineDeps["commandRun"]
  private readonly commandCancel: CommandPipelineDeps["commandCancel"]
  private readonly commandReassign: CommandPipelineDeps["commandReassign"]
  private readonly commandTakeoverSubmit: CommandPipelineDeps["commandTakeoverSubmit"]
  private readonly commandAmendScope: CommandPipelineDeps["commandAmendScope"]
  private readonly commandSendBackDivergence: CommandPipelineDeps["commandSendBackDivergence"]
  private readonly divergenceHold: CommandPipelineDeps["divergenceHold"]
  private readonly commandAdoptDescendant: CommandPipelineDeps["commandAdoptDescendant"]
  private readonly commandVerifyRetained: CommandPipelineDeps["commandVerifyRetained"]
  private readonly commandSettleStartup: CommandPipelineDeps["commandSettleStartup"]
  private readonly commandRequestChanges: CommandPipelineDeps["commandRequestChanges"]
  private readonly commandRetainedRepair: CommandPipelineDeps["commandRetainedRepair"]
  private readonly commandReconcile: CommandPipelineDeps["commandReconcile"]
  private readonly commandResumeOrRetry: CommandPipelineDeps["commandResumeOrRetry"]
  private readonly validArchitect: CommandPipelineDeps["validArchitect"]
  private readonly requestTick: CommandPipelineDeps["requestTick"]
  private readonly wakeScheduler: CommandPipelineDeps["wakeScheduler"]

  constructor(
    private readonly core: RuntimeCore,
    private readonly deps: CommandPipelineDeps,
  ) {
    this.ensureArchitectOwner = (...args) => deps.ensureArchitectOwner(...args)
    this.assertSchedulerActive = (...args) => deps.assertSchedulerActive(...args)
    this.cleanupAuditDiagnostics = (...args) => deps.cleanupAuditDiagnostics(...args)
    this.assertCombinedVerificationResume = (...args) =>
      deps.assertCombinedVerificationResume(...args)
    this.prepareResumeContinuation = (...args) => deps.prepareResumeContinuation(...args)
    this.prepareStartupSettlement = (...args) => deps.prepareStartupSettlement(...args)
    this.prepareAdoption = (...args) => deps.prepareAdoption(...args)
    this.prepareRetainedRepair = (...args) => deps.prepareRetainedRepair(...args)
    this.prepareReviewInputReconciliation = (...args) =>
      deps.prepareReviewInputReconciliation(...args)
    this.prepareRetainedVerification = (...args) => deps.prepareRetainedVerification(...args)
    this.observeRetainedRepairCandidate = (...args) => deps.observeRetainedRepairCandidate(...args)
    this.retainedRepairBackgroundProblem = (...args) =>
      deps.retainedRepairBackgroundProblem(...args)
    this.retainedRepairObservation = (...args) => deps.retainedRepairObservation(...args)
    this.retainedRepairWorkerProblem = (...args) => deps.retainedRepairWorkerProblem(...args)
    this.commandRun = (...args) => deps.commandRun(...args)
    this.commandCancel = (...args) => deps.commandCancel(...args)
    this.commandReassign = (...args) => deps.commandReassign(...args)
    this.commandTakeoverSubmit = (...args) => deps.commandTakeoverSubmit(...args)
    this.commandAmendScope = (...args) => deps.commandAmendScope(...args)
    this.commandSendBackDivergence = (...args) => deps.commandSendBackDivergence(...args)
    this.divergenceHold = (...args) => deps.divergenceHold(...args)
    this.commandAdoptDescendant = (...args) => deps.commandAdoptDescendant(...args)
    this.commandVerifyRetained = (...args) => deps.commandVerifyRetained(...args)
    this.commandSettleStartup = (...args) => deps.commandSettleStartup(...args)
    this.commandRequestChanges = (...args) => deps.commandRequestChanges(...args)
    this.commandRetainedRepair = (...args) => deps.commandRetainedRepair(...args)
    this.commandReconcile = (...args) => deps.commandReconcile(...args)
    this.commandResumeOrRetry = (...args) => deps.commandResumeOrRetry(...args)
    this.validArchitect = deps.validArchitect
    this.requestTick = deps.requestTick
    this.wakeScheduler = deps.wakeScheduler
  }

  private get store() {
    return this.core.store
  }

  private get host() {
    return this.core.host
  }

  private get directory() {
    return this.core.directory
  }

  /**
   * Async Git proofs a command needs, gathered before its transaction:
   * integration containment (`integrated`) and baseline
   * reachability (an explicit `baseCommit`).
   */
  async preflightProofs(command: CommandInput, plan: PlanRow) {
    const directory = this.core.planWorkspaceDirectory(plan.body)
    const bases = new Map<string, BaseReach>()
    if (command.baseCommit)
      bases.set(
        command.baseCommit,
        await baseReachable(
          directory,
          command.baseCommit,
          "HEAD",
          this.store.repository.read((db) => knownTree(db, command.baseCommit)),
        ),
      )
    const preflight =
      command.action === "integrated" ? await this.preflightIntegration(command, plan) : undefined
    return {
      bases,
      integration: preflight?.integration,
      ...(preflight?.managedTargetIntegration
        ? { managedTargetIntegration: preflight.managedTargetIntegration }
        : {}),
      ...(preflight?.review ? { review: preflight.review } : {}),
      ...(preflight?.mergedDelivery ? { mergedDelivery: preflight.mergedDelivery } : {}),
      ...(preflight?.mergedCloseoutReview
        ? { mergedCloseoutReview: preflight.mergedCloseoutReview }
        : {}),
    }
  }

  private integrationArtifact(command: CommandInput, plan: PlanRow): string | undefined {
    const task = command.taskID
      ? this.store.nodes(plan.id).find((node) => node.task_id === command.taskID)
      : undefined
    return task?.artifact ?? plan.artifact ?? undefined
  }

  private async preflightIntegration(
    command: CommandInput,
    plan: PlanRow,
  ): Promise<{
    integration?: IntegrationProof
    managedTargetIntegration?: ManagedTargetIntegration
    review?: ReviewLanding
    mergedDelivery?: MergedDeliveryEvidence
    mergedCloseoutReview?: MergedCloseoutReview
  }> {
    const directory = this.core.planWorkspaceDirectory(plan.body)
    const artifact = this.integrationArtifact(command, plan)
    if (!artifact) return {}
    const targets = new CodeReviewIntegrationTargetStore(this.store.repository)
    const registeredTarget = command.targetBranch && targets.targetByBranch(command.targetBranch)
    const deliveryTarget =
      registeredTarget &&
      registeredTarget.target.repository &&
      registeredTarget.target.pullRequest?.number
        ? registeredTarget
        : undefined
    if (deliveryTarget) await this.deps.checkOpenTaskPR(deliveryTarget.target.id, true)
    const attempt = command.taskID
      ? this.store
          .attempts(plan.id)
          .filter(
            (candidate) => candidate.task_id === command.taskID && candidate.artifact === artifact,
          )
          .at(-1)
      : undefined
    const proof = await proofForArtifact((run) => this.store.repository.read(run), directory, {
      artifact,
      attemptID: attempt?.id,
      base: attempt?.base_commit,
      ...(registeredTarget && command.targetBranch
        ? { target: await resolveLocalTargetHead(directory, command.targetBranch) }
        : {}),
    })
    if (deliveryTarget) {
      const remote = {
        projectID: this.core.projectID,
        targetID: deliveryTarget.target.id,
        targetBranch: deliveryTarget.target.branch,
        directory,
        targetHead: proof.head,
      }
      const mergedDelivery = await preflightMergedDelivery(
        this.store,
        command.taskID
          ? {
              ...remote,
              scope: "task",
              acceptedArtifacts: [{ planID: plan.id, taskID: command.taskID, artifact }],
            }
          : { ...remote, scope: "plan", planID: plan.id, artifact },
      )
      if (mergedDelivery) {
        if ((command.batchTaskIDs?.length ?? 0) > 1)
          throw new Error("This PR has merged. Record each contributing task or its complete plan.")
        const mergedCloseoutReview = await prepareMergedCloseoutReview({
          store: this.store,
          plan,
          command,
          directory,
          targetHead: proof.head,
          targetBranch: remote.targetBranch,
          delivery: mergedDelivery,
        })
        return { integration: proof, mergedDelivery, mergedCloseoutReview }
      }
    }
    const managedTargetIntegration = command.taskID
      ? await prepareManagedTargetIntegration({
          store: this.store,
          projectID: this.core.projectID,
          plan,
          command,
          proof,
        })
      : undefined
    const publicationTarget =
      !command.taskID && command.targetBranch
        ? targets.targetByBranch(command.targetBranch)
        : undefined
    const review = await prepareReviewLanding({
      host: this.host,
      store: this.store,
      plan,
      command,
      projectID: this.core.projectID,
      directory,
      head: proof.head,
      before: managedTargetIntegration?.targetBeforeRevision,
      ...(publicationTarget?.target.remote && publicationTarget.target.repository
        ? {
            publicationTarget: {
              id: publicationTarget.target.id,
              observedHead: publicationTarget.observedHead,
            },
          }
        : {}),
    })
    return { integration: proof, managedTargetIntegration, review }
  }
  async runCommand(input: unknown, caller: string, admission: boolean): Promise<unknown> {
    const command = CommandInput.parse(withoutLegacyVersion(input))
    if (admission && command.action !== "run")
      throw new Error("Only admission runs without an Architect caller")
    if (command.action === "change-model") {
      const prior = this.store.priorCommand<unknown>(command.requestID, { command, caller })
      if (prior !== undefined) return prior
      const { plan } = await this.admitCommandPlan(command, caller, admission)
      return changePlanModel(
        this.core,
        command,
        caller,
        plan,
        this.validArchitect,
        this.prepareResumeContinuation,
      )
    }
    // The runtime samples host and Git facts asynchronously, then commits only
    // against the plan version it read first. A scheduler tick that moved the
    // plan in between sends the command back through the machine against the
    // fresh version, until it applies or the machine itself refuses it.
    for (;;) {
      try {
        return await this.runCommandOnce(command, caller, admission)
      } catch (error) {
        if (!(error instanceof PlanMovedDuringCommand)) throw error
      }
    }
  }
  async runCommandOnce(command: PlanCommand, caller: string, admission: boolean): Promise<unknown> {
    const prior = this.store.priorCommand<unknown>(command.requestID, { command, caller })
    if (prior !== undefined) return prior
    // Resolve host facts before the transaction, then recheck against the version read here.
    const { plan: old, callerIsArchitect } = await this.admitCommandPlan(command, caller, admission)
    const baseVersion = old.version
    // Only moving an attempt into the shared home reads that home's checkout as its source.
    if (command.workspaceMode === "shared") await this.core.observePlanWorkspace(old.body, old.id)
    let continuedOwner: string | undefined
    const configuredWorkers = new Map<string, ModelPolicy | undefined>()
    if (command.action === "run") {
      const proposal = PlanInput.parse(JSON.parse(old.body))
      if (!proposal.workerModel) {
        const agents = new Set(proposal.nodes.map((node) => plannedWorkerAgent(proposal, node)))
        await Promise.all(
          Array.from(agents, async (agent) => {
            configuredWorkers.set(agent, await this.host.workerModel?.(agent))
          }),
        )
      }
    }
    let ownerSession = await this.commandOwnerSession(command, old)
    // Integration and baseline proofs run before the transaction (they read Git
    // asynchronously) and are consumed, never recomputed, inside it.
    const preflight = await this.preflightProofs(command, old)
    const resumption =
      command.action === "resume" && command.taskID
        ? await this.prepareResumeContinuation(old, command, ownerSession, command.taskID)
        : undefined
    if (command.action === "resume" && !command.taskID)
      this.assertCombinedVerificationResume(old, command, ownerSession)
    if (command.action === "run" && !this.validArchitect(ownerSession)) {
      ownerSession = await this.ensureArchitectOwner(old, ownerSession, false)
      continuedOwner = ownerSession.id
    }
    const adoptionSeed =
      command.action === "adopt-descendant"
        ? await this.prepareAdoption(old, command, caller, ownerSession)
        : undefined
    const retainedVerificationSeed =
      command.action === "verify-retained"
        ? await this.prepareRetainedVerification(old, command, caller, ownerSession)
        : undefined
    const retainedRepair =
      command.action === "retained-repair" && !this.divergenceHold(old, command.taskID)
        ? await this.prepareRetainedRepair(old, command, caller, ownerSession)
        : undefined
    const reviewInput = await this.prepareReviewInputReconciliation(
      old,
      command,
      caller,
      ownerSession,
    )
    const startupSettlement =
      command.action === "settle-startup"
        ? await this.prepareStartupSettlement(old, command, ownerSession)
        : undefined

    if (retainedVerificationSeed)
      ownerSession = await this.revalidateRetainedVerification(
        old,
        caller,
        retainedVerificationSeed,
        ownerSession,
      )
    if (retainedRepair)
      await this.revalidateRetainedRepair(old, caller, baseVersion, retainedRepair)
    // Native cleanup observations are sampled outside the command transaction,
    // then published only if the recorded plan version is still current.
    const cleanupDiagnostics =
      command.action === "audit" ? await this.cleanupAuditDiagnostics(old) : undefined
    const obs = new GitObservations()
    let returnWorker: CommandContext["returnWorker"]
    if (command.action === "request-changes") {
      const latest = command.taskID && this.store.latestAttemptID(old.id, command.taskID)
      const attempt = latest && this.store.attempt(latest)
      const divergence = this.divergenceHold(old, command.taskID)
      if (
        old.state === "blocked" &&
        !divergence &&
        holdFamily(old.reason ?? "")?.name !== "combined-verification"
      )
        throw new Error("Resolve the current plan hold before requesting changes")
      if (
        !attempt ||
        (divergence
          ? attempt.id !== divergence.attemptID || attempt.state !== "verifying"
          : attempt.state !== "accepted")
      )
        throw new Error("Request changes after the task worker has completed its assignment")
      const session = await this.host.session(attempt.session_id, { messages: true })
      if (session && (nativeSessionHasActivity(session) || session.turn?.state === "pending"))
        throw new Error("Wait for the assigned worker turn to settle before requesting changes")
      if (
        session &&
        (session.projectID !== this.core.projectID ||
          session.metadata?.lazersAttemptID !== attempt.id ||
          (session.directory !== attempt.workspace &&
            realpathSync(session.directory) !== realpathSync(attempt.workspace)) ||
          !matchesAttemptWorkerAgent(session.agent, attempt.policy, old.body))
      )
        throw new Error("The native session no longer matches this task assignment")
      returnWorker = {
        attemptID: attempt.id,
        inputID: attempt.message_id,
        sessionID: attempt.session_id,
        replaceSession: !session || session.archived,
        scopePaths: divergence ? (divergence.paths ?? []) : undefined,
      }
    }
    const ctx: CommandContext = {
      returnWorker,
      command,
      caller,
      callerIsArchitect,
      baseVersion,
      continuedOwner,
      configuredWorkers,
      ownerSession,
      preflight,
      terminalContinuation: resumption?.terminalContinuation,
      terminalRepairContinuation: resumption?.terminalRepairContinuation,
      adoptionSeed,
      retainedVerificationSeed,
      retainedRepair,
      reviewInput,
      startupSettlement,
      cleanupDiagnostics,
      obs,
    }
    const result = await obs.run(
      () =>
        this.store.command(command.requestID, { command, caller }, (db) =>
          this.applyCommandIn(db, ctx),
        ),
      () => this.assertSchedulerActive(),
    )
    if (commandWakesScheduler(command, result)) this.wakeScheduler?.()
    if (
      command.action === "verify-retained" ||
      command.action === "pause" ||
      command.action === "unpause"
    )
      await this.requestTick()
    return result
  }
  /** Authorize the caller before applying any legacy plan routing. */
  async admitCommandPlan(command: PlanCommand, caller: string, admission: boolean) {
    const old = this.store.plan(command.planID)
    if (!old) throw new Error("Plan not found")
    // The recorded state decides legality; reject before any asynchronous owner recovery effect.
    const unavailable = planCommandProblem(old.state, command)
    if (unavailable) throw new Error(unavailable)
    let callerIsArchitect = false
    if (command.action !== "audit" && !admission) {
      callerIsArchitect = this.validArchitect(await this.host.session(caller))
      if (!callerIsArchitect)
        throw new Error("A live Architect session of this project must command the plan")
    }
    return { plan: old, callerIsArchitect }
  }
  async commandOwnerSession(
    command: PlanCommand,
    old: PlanRow,
  ): Promise<HostSession | null | undefined> {
    const target = command.action === "reassign" ? command.targetSessionID : old.owner
    if (
      ![
        "run",
        "pause",
        "unpause",
        "reassign",
        "reconcile",
        "resume",
        "retry",
        "adopt-descendant",
        "settle-startup",
        "retained-repair",
        "verify-retained",
      ].includes(command.action)
    )
      return undefined
    if (!target) throw new Error("Target session required")
    return this.host.session(target)
  }
  /** Re-reads the owner (and repair candidate) at the last moment before a retained verification reserves. */
  async revalidateRetainedVerification(
    old: PlanRow,
    caller: string,
    seed: RetainedVerificationSeed,
    ownerSession: HostSession | null | undefined,
  ) {
    const [currentOwner, currentPlan] = await Promise.all([
      this.host.session(caller),
      Promise.resolve(this.store.plan(old.id)),
    ])
    if (
      !this.validArchitect(currentOwner) ||
      !currentPlan ||
      currentPlan.revision !== seed.planRevision
    )
      throw new Error("Retained verification owner or plan revision changed before reservation")
    let observed = ownerSession
    const observeOwner = async () => {
      observed = await this.host.session(caller)
      if (!this.validArchitect(observed))
        throw new Error("Retained verification owner changed during final native admission")
    }
    if (seed.repair) {
      const latest = this.store.attempts(old.id).find((a) => a.id === seed.attemptID)
      if (!latest) throw new Error("Retained repair attempt disappeared before reservation")
      await this.observeRetainedRepairCandidate(currentPlan, latest, seed.repair, observeOwner)
    } else {
      await observeOwner()
      const source = this.store.read((db) => taskPhase(db, seed.taskID))
      if (source?.operation_id === seed.attemptID && source.session_id === seed.originalSessionID) {
        const worker = await this.host.session(seed.originalSessionID, { messages: true })
        if (worker && (nativeSessionHasActivity(worker) || worker.turn?.state === "pending"))
          throw new Error(
            "Wait for the original worker turn to settle before retained verification",
          )
      }
    }
    return observed
  }
  async revalidateRetainedRepair(
    old: PlanRow,
    caller: string,
    baseVersion: number,
    retainedRepair: RetainedRepairSeed,
  ) {
    const attempt = this.store
      .attempts(old.id)
      .find((candidate) => candidate.id === retainedRepair.attemptID)
    if (!attempt)
      throw new Error("Retained repair attempt changed before final native revalidation")
    if (this.store.plan(old.id)?.version !== baseVersion) throw new PlanMovedDuringCommand()
    const observedOwner = await this.host.session(old.owner)
    if (!this.validArchitect(observedOwner) || observedOwner.id !== caller)
      throw new Error("Retained repair owner changed before final admission")
    // One worker read, compared against the observation the repair was prepared on, then the
    // owner is read again: a change in either after the worker read still stops admission.
    const worker = await this.host.session(attempt.session_id, { messages: true })
    const problem = this.retainedRepairWorkerProblem(
      old,
      attempt,
      worker,
      retainedRepair.nativeInputID,
      retainedRepair.model,
    )
    const backgroundProblem = this.retainedRepairBackgroundProblem(
      worker,
      retainedRepair.nativeInputID,
    )
    if (
      problem ||
      backgroundProblem ||
      !worker ||
      this.retainedRepairObservation(worker) !== retainedRepair.workerObservation
    )
      throw new Error(problem ?? "Retained worker changed before final admission")
    const confirmedOwner = await this.host.session(old.owner)
    if (!this.validArchitect(confirmedOwner) || confirmedOwner.id !== caller)
      throw new Error("Retained repair owner changed during final admission")
    if (this.store.plan(old.id)?.version !== baseVersion) throw new PlanMovedDuringCommand()
  }
  /** The command's one transaction: re-check the plan version, then apply the action. */
  applyCommandIn(db: Database, ctx: CommandContext) {
    const { command, continuedOwner, baseVersion } = ctx
    const plan = this.store.plan(command.planID)!
    if (plan.version !== baseVersion) throw new PlanMovedDuringCommand()
    const unavailableNow = planCommandProblem(plan.state, command)
    if (unavailableNow) throw new Error(unavailableNow)
    // Commit owner adoption with the original request receipt. If native
    // creation succeeds but this command fails, exact replay can recover it
    // without granting an old owner authority over a reassigned plan.
    if (continuedOwner) this.store.updatePlanOwner(plan.id, plan.owner, continuedOwner)
    const activeAdoptions = this.store.activeAdoptions(plan.id)
    if (activeAdoptions.length && !["adopt-descendant", "cancel", "audit"].includes(command.action))
      throw new Error(
        "A descendant adoption is pending; only its adoption or cancellation is allowed",
      )
    return this.dispatchCommandIn(db, ctx, plan)
  }
  dispatchCommandIn(db: Database, ctx: CommandContext, plan: PlanRow) {
    const { command, caller, ownerSession, callerIsArchitect, cleanupDiagnostics } = ctx
    if (["integrated", "integration-target"].includes(command.action))
      return this.dispatchIntegrationCommand(db, ctx, plan)
    if (command.action === "request-changes") return this.commandRequestChanges(db, ctx, plan)
    if (command.action === "retained-repair")
      return this.divergenceHold(plan, command.taskID)
        ? this.commandSendBackDivergence(db, ctx, plan)
        : this.commandRetainedRepair(db, ctx, plan)
    if (command.action === "amend-scope") return this.commandAmendScope(db, ctx, plan)
    if (command.action === "adopt-descendant") return this.commandAdoptDescendant(ctx, plan)
    if (command.action === "verify-retained") return this.commandVerifyRetained(db, ctx, plan)
    if (command.action === "pause" || command.action === "unpause")
      return changeDispatchPause(this.store, plan, command, caller, callerIsArchitect)
    if (command.action === "schedule") return this.dispatchScheduleCommand(ctx, plan)
    if (command.action === "audit")
      return {
        status: "audited",
        ...this.store.audit(),
        version: plan.version,
        ...(cleanupDiagnostics ? { cleanupDiagnostics } : {}),
      }
    if (command.action === "settle-startup") return this.commandSettleStartup(db, ctx, plan)
    if (command.action === "reassign") return this.commandReassign(db, ctx, plan)
    if (command.action === "cancel") return this.commandCancel(db, ctx, plan)
    if (command.action === "takeover-submit") return this.commandTakeoverSubmit(ctx, plan)
    if (command.action === "resume" || command.action === "retry")
      return this.commandResumeOrRetry(db, ctx, plan)
    if (command.action === "reconcile") return this.commandReconcile(db, ctx, plan)
    return this.commandRun(db, ctx, plan)
  }

  private dispatchScheduleCommand(ctx: CommandContext, plan: PlanRow) {
    return changeSchedule(
      this.store,
      plan,
      ctx.command,
      ctx.caller,
      this.core.planWorkspaceDirectory(plan.body),
      ctx.preflight.bases,
    )
  }

  private dispatchIntegrationCommand(db: Database, ctx: CommandContext, plan: PlanRow) {
    return ctx.command.action === "integrated"
      ? this.dispatchIntegration(db, ctx, plan)
      : this.dispatchIntegrationTarget(db, ctx, plan)
  }

  private dispatchIntegration(db: Database, ctx: CommandContext, plan: PlanRow) {
    const { command, preflight, obs } = ctx
    const directory = this.core.planWorkspaceDirectory(plan.body)
    const targetBranch = command.targetBranch
    if (!targetBranch) throw new Error("Integration requires a reviewed target branch")
    obs.git(directory, ["check-ref-format", "--branch", targetBranch])
    const registeredTarget = new CodeReviewIntegrationTargetStore(
      this.store.repository,
    ).targetByBranch(targetBranch)
    const currentHead = obs.git(directory, ["rev-parse", "HEAD"])
    const targetHead = registeredTarget
      ? obs.git(directory, ["rev-parse", "--verify", `${localTargetRef(targetBranch)}^{commit}`])
      : currentHead
    return recordIntegration(
      this.store,
      db,
      plan,
      command,
      ctx.caller,
      obs.git(directory, ["branch", "--show-current"]),
      currentHead,
      targetHead,
      preflight.integration,
      preflight.managedTargetIntegration,
      this.core.projectID,
      preflight.review,
      preflight.mergedDelivery,
      preflight.mergedCloseoutReview,
      this.core.now,
    )
  }

  private dispatchIntegrationTarget(db: Database, ctx: CommandContext, plan: PlanRow) {
    const { command, obs } = ctx
    const directory = this.core.planWorkspaceDirectory(plan.body)
    const targetBranch = command.targetBranch
    const baseBranch = command.targetBaseBranch
    const baseRevision = command.targetBaseRevision
    if (!targetBranch || !baseBranch || !baseRevision)
      throw new Error("Integration target setup requires its branch and selected base")
    obs.git(directory, ["check-ref-format", "--branch", targetBranch])
    obs.git(directory, ["check-ref-format", "--branch", baseBranch])
    const targetStore = new CodeReviewIntegrationTargetStore(this.store.repository)
    const existing = targetStore.targetByBranch(targetBranch)
    const remote = command.targetRemote ?? existing?.target.remote ?? undefined
    const repository = remote ? enrollmentRepository(obs, directory, remote) : undefined
    const pr =
      repository && remote && command.targetPullRequest
        ? enrolledPullRequest(command.targetPullRequest, repository)
        : undefined
    if (existing?.target.remote && remote !== existing.target.remote)
      throw new Error("Integration target is already bound to a different Git remote")
    if (
      pr &&
      existing?.target.pullRequest?.number &&
      existing.target.pullRequest.number !== pr.number
    )
      throw new Error("Integration target is already bound to a different pull request")
    const published =
      pr && remote && repository
        ? obs.read(JSON.stringify(["enroll-pr", directory, remote, repository, pr.number]), () =>
            this.deps.observePullRequest(
              { directory, remote, repository, pullRequest: pr.number! },
              AbortSignal.timeout(30_000),
            ),
          )
        : undefined
    if (
      published &&
      (published.state !== "OPEN" ||
        published.branch !== targetBranch ||
        published.head !== command.expectedTargetHead ||
        published.base !== baseBranch ||
        !published.baseHead)
    )
      throw new Error(
        `GitHub now reports PR #${published.number} ${published.state} at ${published.branch}@${published.head} targeting ${published.base}@${published.baseHead ?? "unknown"}. Re-inspect this comparison before enrolling it.`,
      )
    const head =
      published?.head ??
      obs.git(directory, ["rev-parse", "--verify", `${localTargetRef(targetBranch)}^{commit}`])
    const baseBranchHead = published?.baseHead
      ? { head: published.baseHead }
      : enrollmentBaseHead({
          db,
          projectDirectory: this.store.repository.projectDirectory,
          obs,
          directory,
          branch: baseBranch,
          remote,
          repository,
          existing: !!existing,
          targets: targetStore,
          planBody: plan.body,
          command,
        })
    const resolvedBaseRevision =
      published?.baseHead ??
      obs.git(directory, ["rev-parse", "--verify", `${baseRevision}^{commit}`])
    const selected = published ? { ...command, targetBaseRevision: resolvedBaseRevision } : command
    return recordIntegrationTarget(this.store, db, plan, selected, this.core.projectID, {
      head,
      advanced:
        !!existing &&
        existing.observedHead !== head &&
        obs.isAncestor(directory, existing.observedHead, head),
      baseBranchHead,
      baseRevision: resolvedBaseRevision,
      baseIsAncestor: published ? undefined : obs.isAncestor(directory, baseRevision, head),
      ...(remote ? { remote } : {}),
      ...(repository ? { repository } : {}),
    })
  }
}

/** Whether a command's outcome leaves work the scheduler should pick up now. */
function commandWakesScheduler(command: PlanCommand, result: unknown): boolean {
  const outcome = result as { status?: unknown; instructionUpdates?: unknown } | null | undefined
  const status = outcome?.status
  switch (command.action) {
    case "run":
      return status === "running"
    case "integration-target":
      return (
        status === "integration-target-recorded" ||
        status === "integration-target-updated" ||
        status === "integration-target-reconciled"
      )
    case "integrated":
      return (
        status === "cleanup-requested" ||
        status === "task-integration-recorded" ||
        status === "publication-requested"
      )
    case "reconcile":
      return status === "reconciling"
    case "cancel":
      return status === "cancelling"
    case "resume":
      return (
        status === "resuming" ||
        status === "verification-resumed" ||
        status === "combined-verification-resumed"
      )
    case "retry":
      return status === "retrying"
    case "amend-scope":
      return (
        status === "scope-narrowed" ||
        status === "scope-instruction-renewed" ||
        (status === "scope-amended" &&
          Array.isArray(outcome?.instructionUpdates) &&
          outcome.instructionUpdates.length > 0)
      )
    case "request-changes":
      return status === "changes-requested"
    case "retained-repair":
      return status === "retained-repair-requested"
    default:
      return false
  }
}
