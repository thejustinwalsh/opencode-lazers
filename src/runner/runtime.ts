import type { Database } from "bun:sqlite"
import { lifecycleTransition } from "./lifecycle-machines.ts"
import {
  finishedSubmissionInput,
  assignedSubmissionInput,
  awaitSubmissionChecks,
  rebindCompletionRoute,
  outstandingResult,
  alreadyReminded,
  missingResultReason,
  remindMissingResult,
  checkingInput,
  completionRow,
  completionAssignment,
  completionContracts,
  observeCompletion,
  submissionReply,
  stagedCompletion,
  completionRole,
} from "./task-completion.ts"
import { finalizeCommit } from "./commit-handoff-finalize.ts"
import {
  type CommitHandoffRecord,
  readCommitHandoff,
  updateCommitHandoff,
} from "./commit-handoff-store.ts"
import { selectionStillCurrent } from "./commit-selection.ts"
import { SelfEvaluationPacket } from "./completion-packet.ts"
import { completionCallReply, recordCompletionReply } from "./completion-replay.ts"
import {
  completionActorID,
  recordCompletionTransition,
  type CompletionTransitionState,
} from "./completion-transition.ts"
import { advanceRoutedCompletion, type RoutedCompletionEvent } from "./routed-completion.ts"
import { section, sectionAsync } from "../diagnostics/stall-probe.ts"
import { ArchivedSessionError } from "../session-archived.ts"
import { terminalPlanStates as terminal } from "./plan-control.ts"
import {
  assertTaskPersonaForManualStart,
  taskStartPlanInput,
  taskStartRequestID,
} from "./task-start.ts"

import { RetainedVerificationExecution } from "./retained-verification-execution.ts"
import { checkSettlementProblem, errorText } from "./runtime-helpers.ts"

import type { RuntimeCore } from "./runtime-core.ts"
import { RuntimeJournal } from "./runtime-journal.ts"
import { ArchitectOwnership } from "./architect-ownership.ts"
import { ArchitectSources } from "./architect-sources.ts"
import { ArchitectRenewal } from "./architect-renewal.ts"
import { Dispatch } from "./dispatch.ts"
import { WorkerObservation } from "./worker-observation.ts"
import { CleanupAudit } from "./cleanup-audit.ts"
import { AttemptAdvance } from "./attempt-advance.ts"
import { Cancellation } from "./cancellation.ts"
import { activeProfile, profileRevisionByID } from "../projects/profile-store.ts"
import { adoptionProfileInput, checkRunProfile } from "../projects/profile-runtime.ts"
import { withProjectWorkspaceMode } from "../projects/settings.ts"
import { CheckActivities } from "./check-activities.ts"
import { VerificationCandidate } from "./verification-candidate.ts"
import { EffectReconciliation } from "./effect-reconciliation.ts"
import { VerificationReview } from "./verification-review.ts"
import { PlanFinish } from "./plan-finish.ts"
import { PlanStep } from "./plan-step.ts"
import { CommandPipeline } from "./command-pipeline.ts"
import { CommandsRecovery } from "./commands-recovery.ts"
import { CommandsRetained } from "./commands-retained.ts"
import { CommandsScope } from "./commands-scope.ts"
import { CommandsControl } from "./commands-control.ts"
import { QueueReview } from "./queue-review.ts"
import { WorkerPreparation } from "./worker-preparation.ts"
import { ContinuationPreparation } from "./continuation-preparation.ts"
import { StartupSettlement } from "./startup-settlement.ts"
import { AdoptionPreparation } from "./adoption-preparation.ts"
import { RetainedRepairPreparation } from "./retained-repair-preparation.ts"
import { RetainedVerificationPreparation } from "./retained-verification-preparation.ts"
import { RetainedRepairRecords } from "./retained-repair-records.ts"
import { AdoptionExecution } from "./adoption-execution.ts"
import { retireNextWorkerSession } from "./cleanup/session-retirement.ts"
import { WorktreeCleanup } from "./worktree-cleanup.ts"
import { OutcomeDelivery } from "./outcome-delivery.ts"
import { RecoveryBundles } from "./recovery-bundle.ts"
import { openConcerns, RecoveryDetector } from "../recovery/detector.ts"
import { WorkerAccounts } from "../recovery/worker-accounts.ts"
import { TakeoverExecution, takeoverAwareHost, type TakeoverResult } from "./takeover.ts"
import { HandoffStore } from "../recovery/handoff/store.ts"

import { privacyStats, safeText } from "../trajectory/privacy.ts"

import { defaultAuditorReport, type AuditorReport } from "./auditor-report.ts"

import { dirname, join } from "node:path"
import { fingerprint } from "../identity.ts"

import { verificationTimeoutDefaults } from "./verification-timeout.ts"
import type { VerificationTimeoutDefaults } from "./verification-timeout.ts"

import { defaultFallowPlanReview, defaultFallowReview, type FallowReview } from "./fallow-check.ts"

import { fallowConfigGate } from "../audit/fallow-gate.ts"
import { FallowConfigRequiredError } from "../audit/fallow-refusal.ts"

import { ensureNotesConfig } from "./change-identity.ts"
import { architectCacheWindowMs, type ArchitectRoutingOptions } from "./architect-routing.ts"
import { stampChangeIdentity } from "./identity-stamp.ts"

import type { HostSession, RunnerHost } from "./host.ts"
import { ModelPolicy, PlanInput, PlanSubmissionInput } from "./schema.ts"
import {
  capturePlanWorkspace,
  observePlanWorkspace,
  planWorkspaceDirectory,
  physicalWorkspaceKey,
} from "./plan-workspace/binding.ts"
import { artifactUnchanged, combineArtifacts, gitAsync } from "./artifacts.ts"

import type { PlanRow, PlanSubmitCommit } from "./store.ts"
import { RunnerStore } from "./store.ts"

import {
  OperatorStartInput,
  type StartTaskInput,
  type StartTaskResult,
  type TaskStartSourceRequired,
} from "../tasks/contract.ts"
import { chooseTaskStartSource, operatorStartSource } from "./plan-workspace/task-source.ts"
import { projectForDirectory } from "../projects/registry.ts"
import type { TaskSpec } from "../task.ts"

import { ModelMappingResolver } from "../models/mapping-resolver.ts"
import { ModelMappingStore } from "../models/mapping-store.ts"
import { ProgressRecorder } from "../progress/recorder.ts"

import { sharedScheduler } from "./scheduler-coordinator.ts"

import { DelegatedAgentCapacity } from "./delegated-agent-capacity.ts"
import { IntegrationReviewExecution } from "./integration-review/execution.ts"
import type { CompletionJevJudge } from "./completion-jev.ts"

import { activeRetainedVerifications } from "./retained-verification/store.ts"
import {
  abortVerificationActivities,
  forgetVerificationActivity,
  startVerificationActivity,
  verificationActivityKey,
} from "./verification-activities.ts"
import type { VerificationActivity } from "./verification-activities.ts"

import type { RetainedDependencyInstaller } from "./retained-verification/isolation.ts"
import { RuntimeOperations } from "./runtime-operations.ts"
import { PublicationService, type PublicationHost } from "./publication/service.ts"
import { installPublication } from "./publication/store.ts"
import { settleTaskDeliveredPlan } from "./integration/record.ts"
import { observePullRequest } from "./stack-watch/host.ts"
import { StackWatchService, type StackWatchHost } from "./stack-watch/service.ts"
import { cleanRestackWorkspace, verifyRestackedChild } from "./pr-delivery/restack.ts"
import { PrDeliveryService, type PrDeliveryHost } from "./pr-delivery/service.ts"
import { wakeReviewActionsAfterForm } from "./pr-delivery/review-watch.ts"
import { completePrCheck, PrCheckDecision, remindPrCheck } from "./pr-delivery/check-decision.ts"
import {
  deliverReviewAction,
  expediteFeedbackFollowUp,
  taskBinding,
} from "./pr-delivery/review-action-delivery.ts"
import type { ReplanTaskPRInput } from "./pr-delivery/replan.ts"

// Recheck external/native facts periodically, but don't repeat full safety
// observations on every ordinary scheduler tick when durable facts are stable.
export type TaskRuntimeOptions = {
  completionFailureLimit?: RuntimeCore["completionFailureLimit"]
  skillGuidance?: RuntimeCore["skillGuidance"]
  gambitRepairGuidance?: RuntimeCore["gambitRepairGuidance"]
  delegatedAgentProjectKey?: string | Promise<string>
  /** Deprecated alias of `architectCacheWindowMs`. */
  architectIdleWindowMs?: number
  architectCacheWindowMs?: number
  /** Resume an interrupted worker without a command. Default true; tests of explicit resume turn it off. */
  autoResumeInterrupted?: boolean
  /** A busy worker with no observable progress this long is interrupted once. Default 30 minutes; 0 disables. */
  workerNoProgressWindowMs?: number
  /** Cancellation waits this long after interrupting a busy worker, then settles without its idleness. Default 30 seconds. */
  cancelIdleWaitMs?: number
  /**
   * Total tokens of a task past which the recovery detector raises a takeover concern, with
   * stronger wording as the spend doubles. Off when undefined. It never stops the worker.
   */
  /** A token ceiling, or a read of it taken at each evaluation. */
  workerSpendCeilingTokens?: number | (() => number | undefined)
  /** Takeover timing; tests shorten it. Defaults in `takeover.ts`. */
  takeoverHandoffWindowMs?: number
  takeoverStopWaitMs?: number
  takeoverPollMs?: number
  /** Review each candidate for introduced duplication and complexity. Default "on". */
  fallowReview?: "on" | "off"
  /** The review itself; defaults to the Fallow analyzer. Tests inject a stub. */
  fallowReviewRun?: FallowReview
  /** The combined-artifact review; defaults to the Fallow analyzer. Tests inject a stub. */
  fallowPlanReviewRun?: FallowReview
  /** The Auditor's baseline and follow-up report; defaults to the durable Fallow report. */
  auditorReportRun?: AuditorReport
  verificationTimeoutDefaults?: VerificationTimeoutDefaults
  now?: () => number
  architectPromptHook?: boolean
  requestTick?: () => Promise<void>
  wakeScheduler?: (delayMs?: number) => void
  retainedDependencyInstaller?: RetainedDependencyInstaller
  beforeRetainedCheckBegin?: (input: {
    operationID: string
    phase: "task"
    checkID: string
  }) => Promise<void>
  publicationHost?: PublicationHost
  stackWatchHost?: StackWatchHost
  prDeliveryHost?: PrDeliveryHost
  onPrReviewAction?: (
    action: import("./pr-delivery/review-watch.ts").PrReviewAction,
    lease: import("./pr-delivery/review-watch.ts").PrReviewActionLease,
  ) => Promise<"submitted" | "manual" | "retry" | void>
}

/** A plan reconcile longer than this leaves a PLAN_STEP_SLOW record naming where the time went. */
const SLOW_RECONCILE_MS = 30_000

/** Only a plan submitted with `draft: true` stays a draft; older drafts predate that choice. */
function explicitDraft(plan: PlanRow): boolean {
  try {
    return (JSON.parse(plan.body) as { draft?: unknown }).draft === true
  } catch {
    return false
  }
}

/** Deprecated alias of `architectCacheWindowMs`; the plugin entry point still passes this option. */
export function architectIdleWindowMs(value: unknown): number {
  return architectCacheWindowMs(value)
}

export class TaskRuntime {
  private readonly outcomeDelivery: OutcomeDelivery
  private readonly recoveryBundles: RecoveryBundles
  private readonly recoveryDetector: RecoveryDetector
  private readonly workerAccounts: WorkerAccounts
  private readonly takeovers: TakeoverExecution
  readonly integrationReviews: IntegrationReviewExecution
  private readonly worktreeCleanup: WorktreeCleanup
  private readonly adoptionExecution: AdoptionExecution
  private readonly retainedVerificationExecution: RetainedVerificationExecution
  private readonly publication?: PublicationService
  private readonly stackWatch?: StackWatchService
  private readonly prDelivery?: PrDeliveryService
  readonly owner = crypto.randomUUID()
  readonly progress: ProgressRecorder
  private readonly core: RuntimeCore
  private readonly journal: RuntimeJournal
  private readonly ownership: ArchitectOwnership
  private readonly sources: ArchitectSources
  private readonly renewal: ArchitectRenewal
  private readonly dispatchModule: Dispatch
  private readonly workerObservation: WorkerObservation
  private readonly cleanupAudit: CleanupAudit
  private readonly attemptAdvance: AttemptAdvance
  private readonly cancellation: Cancellation
  private readonly checkActivities: CheckActivities
  private readonly verificationCandidate: VerificationCandidate
  private readonly effectReconciliation: EffectReconciliation
  private readonly verificationReview: VerificationReview
  private readonly planFinish: PlanFinish
  private readonly planStep: PlanStep
  private readonly commandPipeline: CommandPipeline
  private readonly commandsRecovery: CommandsRecovery
  private readonly commandsRetained: CommandsRetained
  private readonly commandsScope: CommandsScope
  private readonly commandsControl: CommandsControl
  private readonly queueReview: QueueReview
  private readonly workerPreparation: WorkerPreparation
  private readonly continuationPreparation: ContinuationPreparation
  private readonly startupSettlement: StartupSettlement
  private readonly adoptionPreparation: AdoptionPreparation
  private readonly retainedRepairPreparation: RetainedRepairPreparation
  private readonly retainedVerificationPrep: RetainedVerificationPreparation
  private readonly repairRecords: RetainedRepairRecords
  private running = false
  private stopped = false
  private readonly pendingCompletionJudgments = new Map<string, Promise<unknown>>()
  private completionJevJudge: CompletionJevJudge | undefined
  /** Start and plan submission cross awaits; `stop()` waits for them before the store closes. */
  private readonly operations = new RuntimeOperations(() => this.stopped)
  private tickRequested = false
  private tickPromise: Promise<void> | undefined
  private readonly idleWaiters: (() => void)[] = []
  private readonly retainedVerificationAborts = new Map<string, AbortController>()
  private readonly retainedVerificationRuns = new Map<string, Promise<void>>()
  private readonly terminalRetainedVerificationCleanupChecks = new Map<
    string,
    { updatedAt: number; checkedAt: number }
  >()
  private readonly now: () => number
  private readonly architectRouting: ArchitectRoutingOptions
  private readonly autoResumeInterrupted: boolean
  private readonly fallowReviewEnabled: boolean
  private reconcileTiming: Map<string, number> | undefined
  private readonly slowRecorded = new Set<string>()
  private readonly workerNoProgressWindowMs: number
  private readonly cancelIdleWaitMs: number
  private readonly verificationTimeoutDefaults: VerificationTimeoutDefaults
  private readonly architectPromptHook: boolean
  private readonly requestTick: () => Promise<void>
  private readonly wakeScheduler: ((delayMs?: number) => void) | undefined
  private readonly retainedDependencyInstaller: RetainedDependencyInstaller | undefined
  private readonly beforeRetainedCheckBegin: TaskRuntimeOptions["beforeRetainedCheckBegin"]
  private prReviewActionHandler: TaskRuntimeOptions["onPrReviewAction"]
  private readonly modelMappingResolver: ModelMappingResolver
  readonly delegatedAgentCapacity: DelegatedAgentCapacity

  private planWorkspaceCoreDependencies() {
    return {
      planWorkspaceDirectory: (body: string) =>
        planWorkspaceDirectory(PlanInput.parse(JSON.parse(body)).home, this.directory),
      observePlanWorkspace: async (body: string, planID?: string) => {
        const input = PlanInput.parse(JSON.parse(body))
        const observation = await observePlanWorkspace(this.directory, input.home)
        if (planID)
          this.store.recordOnce(planID, null, "PLAN_HOME_OBSERVED", {
            directory: observation.directory,
            branch: observation.branch,
            head: observation.head,
          })
        return observation
      },
    }
  }

  private readonly observeCheckPR: typeof observePullRequest

  constructor(
    readonly store: RunnerStore,
    readonly host: RunnerHost,
    readonly projectID: string,
    progress?: ProgressRecorder,
    options: TaskRuntimeOptions = {},
  ) {
    // Attempts the Architect works itself have no native session: one choke point reads them as absent.
    this.observeCheckPR = options.stackWatchHost?.observePullRequest ?? observePullRequest
    this.host = takeoverAwareHost(host)
    this.progress = progress ?? new ProgressRecorder(store, projectID)
    this.now = options.now ?? Date.now
    this.delegatedAgentCapacity = new DelegatedAgentCapacity(
      store.repository,
      options.delegatedAgentProjectKey,
      { now: () => this.now() },
    )
    this.autoResumeInterrupted = options.autoResumeInterrupted ?? true
    this.fallowReviewEnabled = (options.fallowReview ?? "on") === "on"
    this.workerNoProgressWindowMs = options.workerNoProgressWindowMs ?? 30 * 60_000
    this.cancelIdleWaitMs = options.cancelIdleWaitMs ?? 30_000
    this.architectRouting = {
      architectCacheWindowMs: architectCacheWindowMs(
        options.architectCacheWindowMs ?? options.architectIdleWindowMs,
      ),
    }
    this.verificationTimeoutDefaults = verificationTimeoutDefaults(
      options.verificationTimeoutDefaults,
    )
    this.architectPromptHook = options.architectPromptHook ?? false
    this.requestTick = options.requestTick ?? (() => this.tick())
    this.wakeScheduler = options.wakeScheduler
    installPublication(store.repository)
    if (options.stackWatchHost) {
      this.stackWatch = new StackWatchService({
        repository: store.repository,
        host: options.stackWatchHost,
        directory: this.directory,
        now: this.now,
        wake: (delay) => this.wakeScheduler?.(delay),
      })
    }
    if (options.prDeliveryHost) {
      this.prDelivery = new PrDeliveryService({
        repository: store.repository,
        host: options.prDeliveryHost,
        cleanWorkspace: (now) => cleanRestackWorkspace(store.repository, this.host, now),
        verifyRewrite: (row, observation, parent, signal) =>
          verifyRestackedChild(store.repository, this.host, row, observation, parent, signal),
        directory: this.directory,
        now: this.now,
        onObserved: (before, after) => {
          this.stackWatch?.synchronizePrDeliveryObservation(before, after)
          if (before.state === "merged" || after.state !== "merged" || after.reason) return
          const binding = taskBinding(this, after.taskID, after.targetID)
          const plan = binding && this.store.plan(binding.planID)
          if (!plan || plan.state === "integrated" || plan.state === "cancelled") return
          this.journal.outcome(
            plan.id,
            {
              status: "pr-merged",
              taskID: after.taskID,
              pullRequestURL: after.pullRequestURL,
              mergeCommit: after.currentMergeCommit,
              targetBranch: after.currentBaseBranch,
            },
            true,
          )
          this.wakeScheduler?.()
        },
        deliverReviewAction: (action, signal, lease) =>
          deliverReviewAction(
            {
              directory: this.directory,
              projectID: this.projectID,
              store: this.store,
              host: this.host,
              validArchitect: this.validArchitect.bind(this),
              onCheckDelivered: (id, sessionID) =>
                this.store.atomic((db) => {
                  db.query(
                    "UPDATE runner_pr_check_decisions SET notified_session=? WHERE action_id=?",
                  ).run(sessionID, id)
                }),
            },
            action,
            signal,
            lease,
          ),
        onReviewAction: async (action, lease) => this.prReviewActionHandler?.(action, lease),
        wake: (delay) => this.wakeScheduler?.(delay),
      })
    }
    if (options.publicationHost) {
      this.publication = new PublicationService({
        repository: store.repository,
        host: options.publicationHost,
        ...(this.prDelivery && {
          reconcileTaskPR: async (targetID: string) => {
            await this.prDelivery!.reconcileTaskPR(targetID, undefined, "publication")
          },
        }),
        now: this.now,
        wake: (at) => this.wakeScheduler?.(Math.max(0, at - this.now())),
        onRefreshRequired: async (row, error) => {
          const binding = taskBinding(this, row.taskID, row.targetID)
          if (!binding || binding.cancelled) return
          const candidate = await combineArtifacts(row.projectDirectory, row.reviewedCommit, [
            error.baseHead,
          ]).catch(() => undefined)
          const current = this.publication?.store.read(row.projectDirectory, row.targetID)
          const authority = taskBinding(this, row.taskID, row.targetID)
          if (
            current?.reviewedCommit !== row.reviewedCommit ||
            current.reason !== error.message ||
            !authority ||
            authority.cancelled ||
            authority.planID !== binding.planID
          )
            return
          this.journal.outcome(
            binding.planID,
            {
              status: "publication-refresh",
              taskID: row.taskID,
              targetBranch: row.headBranch,
              reviewedCommit: row.reviewedCommit,
              baseBranch: row.baseBranch,
              baseHead: error.baseHead,
              ...(candidate ? { candidate } : {}),
            },
            true,
          )
          this.wakeScheduler?.()
        },
        onPublished: async (row, result, context) => {
          await this.stackWatch?.enrollPublished(row, result, context)
        },
      })
    }
    this.retainedDependencyInstaller = options.retainedDependencyInstaller
    this.beforeRetainedCheckBegin = options.beforeRetainedCheckBegin
    this.modelMappingResolver = new ModelMappingResolver(new ModelMappingStore(store.repository))
    this.core = {
      store: this.store,
      host: this.host,
      projectID: this.projectID,
      owner: this.owner,
      directory: this.directory,
      dataDirectory: this.dataDirectory,
      now: this.now,
      progress: this.progress,
      completionFailureLimit: options.completionFailureLimit,
      skillGuidance: options.skillGuidance,
      gambitRepairGuidance: options.gambitRepairGuidance,
      ...this.planWorkspaceCoreDependencies(),
    }
    this.journal = new RuntimeJournal(this.core, {
      wakeScheduler: this.wakeScheduler,
      workerObservationCurrent: (...args) =>
        this.workerObservation.workerObservationCurrent(...args),
      startupRecoveryAuthorization: (...args) =>
        this.startupSettlement.startupRecoveryAuthorization(...args),
      startupRecoveryAuthorityCurrent: (...args) =>
        this.startupSettlement.startupRecoveryAuthorityCurrent(...args),
      holdAdoption: (...args) => this.adoptionExecution.holdAdoption(...args),
    })
    this.checkActivities = new CheckActivities(this.core, {
      requestTick: () => this.requestTick(),
      verificationTimeoutDefaults: this.verificationTimeoutDefaults,
      retainedVerificationAborts: this.retainedVerificationAborts,
      retainedVerificationExecution: () => this.retainedVerificationExecution,
      adoptionExecution: () => this.adoptionExecution,
      reconcileEffect: (...args) => this.effectReconciliation.reconcileEffect(...args),
      checkProfile: (revisionID) => this.activeCheckProfile(revisionID),
    })
    this.verificationCandidate = new VerificationCandidate(this.core, {
      hold: (...args) => this.journal.hold(...args),
      effect: (...args) => this.journal.effect(...args),
      outcome: (...args) => this.journal.outcome(...args),
      uncertain: (...args) => this.journal.uncertain(...args),
      supersedeEffect: (...args) => this.journal.supersedeEffect(...args),
      checkActivity: (...args) => this.checkActivities.checkActivity(...args),
      startCheckActivity: (...args) => this.checkActivities.startCheckActivity(...args),
      verificationDeadline: (...args) => this.checkActivities.verificationDeadline(...args),
      deadlineAwaitingTaskContinuation: (...args) =>
        this.checkActivities.deadlineAwaitingTaskContinuation(...args),
      verificationTarget: (...args) => this.checkActivities.verificationTarget(...args),
      runVerificationCheck: (...args) => this.checkActivities.runVerificationCheck(...args),
      preparationAllowed: (...args) => this.dispatchModule.preparationAllowed(...args),
      retainedRepairGeneration: (...args) => this.repairRecords.retainedRepairGeneration(...args),
      failAttempt: (...args) => this.verificationReview.failAttempt(...args),
      startAuditorReport: (...args) => this.verificationReview.startAuditorReport(...args),
      verificationTimeoutDefaults: this.verificationTimeoutDefaults,
      activeProfile: () => activeProfile(this.store.repository, this.directory),
      retainedDependencyInstaller: this.retainedDependencyInstaller,
    })
    this.effectReconciliation = new EffectReconciliation(this.core, {
      wakeScheduler: this.wakeScheduler,
      preparationAllowed: (attempt) => this.dispatchModule.preparationAllowed(attempt),
      supersedeEffect: (...args) => this.journal.supersedeEffect(...args),
      uncertain: (...args) => this.journal.uncertain(...args),
      hold: (...args) => this.journal.hold(...args),
      failAttempt: (...args) => this.verificationReview.failAttempt(...args),
      receipt: (...args) => this.journal.receipt(...args),
      checkActivity: (...args) => this.checkActivities.checkActivity(...args),
      resumeStartupRecovery: (...args) => this.startupSettlement.resumeStartupRecovery(...args),
      requestRetick: () => {
        this.tickRequested = true
      },
    })
    this.verificationReview = new VerificationReview(this.core, {
      hold: (...args) => this.journal.hold(...args),
      effect: (...args) => this.journal.effect(...args),
      checkActivity: (...args) => this.checkActivities.checkActivity(...args),
      startCheckActivity: (...args) => this.checkActivities.startCheckActivity(...args),
      acceptVerifiedAttempt: (...args) => this.verificationCandidate.acceptVerifiedAttempt(...args),
      captureAutomaticFixes: (...args) => this.verificationCandidate.captureAutomaticFixes(...args),
      captureFailedWorkspace: (...args) =>
        this.verificationCandidate.captureFailedWorkspace(...args),
      collectCheckReceipts: (...args) => this.verificationCandidate.collectCheckReceipts(...args),
      commitVerificationCandidate: (...args) =>
        this.verificationCandidate.commitVerificationCandidate(...args),
      prepareVerificationCandidate: (...args) =>
        this.verificationCandidate.prepareVerificationCandidate(...args),
      recordAttemptArtifact: (...args) => this.verificationCandidate.recordAttemptArtifact(...args),
      verificationAwaitsTaskContinuation: (...args) =>
        this.verificationCandidate.verificationAwaitsTaskContinuation(...args),
      verificationCurrentGuard: (...args) =>
        this.verificationCandidate.verificationCurrentGuard(...args),
      retainedRepairGeneration: (...args) => this.repairRecords.retainedRepairGeneration(...args),
      retainedRepairForAttempt: (...args) => this.repairRecords.retainedRepairForAttempt(...args),
      stampIdentity: (...args) => this.stampIdentity(...args),
      fallowReviewEnabled: this.fallowReviewEnabled,
      delegatedAgentCapacity: this.delegatedAgentCapacity,
      fallowReviewRun: options.fallowReviewRun ?? defaultFallowReview,
      fallowPlanReviewRun: options.fallowPlanReviewRun ?? defaultFallowPlanReview,
      auditorReportRun: options.auditorReportRun ?? defaultAuditorReport,
    })
    this.planFinish = new PlanFinish(this.core, {
      effect: (...args) => this.journal.effect(...args),
      supersedeEffect: (...args) => this.journal.supersedeEffect(...args),
      hold: (...args) => this.journal.hold(...args),
      outcome: (...args) => this.journal.outcome(...args),
      receipt: (...args) => this.journal.receipt(...args),
      uncertain: (...args) => this.journal.uncertain(...args),
      checkActivity: (...args) => this.checkActivities.checkActivity(...args),
      startCheckActivity: (...args) => this.checkActivities.startCheckActivity(...args),
      runVerificationCheck: (...args) => this.checkActivities.runVerificationCheck(...args),
      verificationDeadline: (...args) => this.checkActivities.verificationDeadline(...args),
      verificationTarget: (...args) => this.checkActivities.verificationTarget(...args),
      missingEvidence: (...args) => this.verificationReview.missingEvidence(...args),
      planFallowReview: (...args) => this.verificationReview.planFallowReview(...args),
      retainedRepairGeneration: (...args) => this.repairRecords.retainedRepairGeneration(...args),
    })
    this.ownership = new ArchitectOwnership(this.core, {
      architectRouting: this.architectRouting,
      journal: this.journal,
    })
    this.repairRecords = new RetainedRepairRecords(this.core, {
      validArchitect: this.ownership.validArchitect.bind(this.ownership),
      preparationAllowed: (...args) => this.dispatchModule.preparationAllowed(...args),
      backgroundBlockReason: (...args) => this.backgroundBlockReason(...args),
    })
    this.retainedVerificationPrep = new RetainedVerificationPreparation(this.core, {
      retainedAttemptModel: (...args) => this.repairRecords.retainedAttemptModel(...args),
      retainedRepairForAttempt: (...args) => this.repairRecords.retainedRepairForAttempt(...args),
      retainedRepairObservation: (...args) => this.repairRecords.retainedRepairObservation(...args),
      retainedRepairWorkerProblem: (...args) =>
        this.repairRecords.retainedRepairWorkerProblem(...args),
      backgroundBlockReason: (...args) => this.backgroundBlockReason(...args),
      validArchitect: this.ownership.validArchitect.bind(this.ownership),
    })
    this.retainedRepairPreparation = new RetainedRepairPreparation(this.core, {
      retainedAttemptModel: (...args) => this.repairRecords.retainedAttemptModel(...args),
      retainedRepairObservation: (...args) => this.repairRecords.retainedRepairObservation(...args),
      retainedRepairWorkerProblem: (...args) =>
        this.repairRecords.retainedRepairWorkerProblem(...args),
      retainedRepairBackgroundProblem: (...args) =>
        this.repairRecords.retainedRepairBackgroundProblem(...args),
      matchesWorkerInput: (...args) => this.workerObservation.matchesWorkerInput(...args),
      validArchitect: this.ownership.validArchitect.bind(this.ownership),
    })
    this.adoptionPreparation = new AdoptionPreparation(this.core, {
      backgroundBlockReason: (...args) => this.backgroundBlockReason(...args),
      validArchitect: this.ownership.validArchitect.bind(this.ownership),
    })
    this.startupSettlement = new StartupSettlement(this.core, {
      preparationAllowed: (...args) => this.dispatchModule.preparationAllowed(...args),
      effect: (...args) => this.journal.effect(...args),
      uncertain: (...args) => this.journal.uncertain(...args),
      validArchitect: this.ownership.validArchitect.bind(this.ownership),
    })
    this.continuationPreparation = new ContinuationPreparation(this.core, {
      matchesWorkerInput: (...args) => this.workerObservation.matchesWorkerInput(...args),
      interruptedChecksFor: (...args) => this.planStep.interruptedChecksFor(...args),
      preparationAllowed: (...args) => this.dispatchModule.preparationAllowed(...args),
      retainedRepairBinding: (...args) => this.repairRecords.retainedRepairBinding(...args),
      validArchitect: this.ownership.validArchitect.bind(this.ownership),
    })
    this.workerPreparation = new WorkerPreparation(this.core, {
      wakeScheduler: this.wakeScheduler,
      effect: (...args) => this.journal.effect(...args),
      supersedeEffect: (...args) => this.journal.supersedeEffect(...args),
      hold: (...args) => this.journal.hold(...args),
      receipt: (...args) => this.journal.receipt(...args),
      uncertain: (...args) => this.journal.uncertain(...args),
      promptAdmissionAllowed: (...args) => this.dispatchModule.promptAdmissionAllowed(...args),
      repairFailureBrief: (...args) => this.verificationReview.repairFailureBrief(...args),
      repairWarningBrief: (...args) => this.verificationReview.repairWarningBrief(...args),
      startAuditorReport: (...args) => this.verificationReview.startAuditorReport(...args),
      retainedRepairForAttempt: (...args) => this.repairRecords.retainedRepairForAttempt(...args),
      retainedRepairPromptCurrent: (...args) =>
        this.repairRecords.retainedRepairPromptCurrent(...args),
      sessionTitle: (...args) => this.ownership.sessionTitle(...args),
      startupWorkspaceReady: (...args) => this.startupSettlement.startupWorkspaceReady(...args),
      workerEvent: (...args) => this.workerObservation.workerEvent(...args),
      parseTransitionPayload: this.repairRecords.parseTransitionPayload.bind(this.repairRecords),
    })
    this.outcomeDelivery = new OutcomeDelivery({
      now: this.now,
      directory: this.directory,
      ensureArchitectOwner: (...args) => this.ownership.ensureArchitectOwner(...args),
      architectRoute: (...args) => this.ownership.architectRoute(...args),
      host: this.host,
      owner: this.owner,
      projectID: this.projectID,
      reconcilePlan: (...args) => this.reconcilePlan(...args),
      store: this.store,
      validArchitect: this.validArchitect.bind(this),
    })
    this.queueReview = new QueueReview(this.core, {
      backgroundBlockReason: (...args) => this.backgroundBlockReason(...args),
      outcome: (...args) => this.journal.outcome(...args),
      fallowGate: (...args) => this.fallowGate(...args),
      outcomeDelivery: this.outcomeDelivery,
      validArchitect: this.ownership.validArchitect.bind(this.ownership),
    })
    const recoveryError = (planID: string, taskID: string, error: unknown) => {
      if (errorText(error).includes("Stale scheduler fence")) throw error
      this.store.recordOnce(planID, taskID, "RECOVERY_BUNDLE_FAILED", {
        error: errorText(error).slice(0, 300),
      })
    }
    this.workerAccounts = new WorkerAccounts({
      store: this.store,
      handoff: new HandoffStore(this.store.repository),
      host: this.host,
      onError: recoveryError,
    })
    this.recoveryDetector = new RecoveryDetector({
      store: this.store,
      handoff: new HandoffStore(this.store.repository),
      now: this.now,
      onError: recoveryError,
      ...(options.workerSpendCeilingTokens === undefined
        ? {}
        : { spendCeilingTokens: options.workerSpendCeilingTokens }),
    })
    this.takeovers = new TakeoverExecution({
      store: this.store,
      host: this.host,
      now: this.now,
      validArchitect: this.validArchitect.bind(this),
      handoff: new HandoffStore(this.store.repository),
      notify: (planID, result) =>
        this.journal.outcome(planID, { status: "takeover-ready", takeover: result }, true),
      holdSlot: (db, attempt, attemptID, fromAttemptID) =>
        this.delegatedAgentCapacity.holdTaskSlotInTransaction(
          db,
          attempt,
          attemptID,
          fromAttemptID,
        ),
      ...(options.takeoverHandoffWindowMs === undefined
        ? {}
        : { handoffWindowMs: options.takeoverHandoffWindowMs }),
      ...(options.takeoverStopWaitMs === undefined
        ? {}
        : { stopWaitMs: options.takeoverStopWaitMs }),
      ...(options.takeoverPollMs === undefined ? {} : { pollMs: options.takeoverPollMs }),
    })
    this.integrationReviews = new IntegrationReviewExecution(this.core, {
      capacity: this.delegatedAgentCapacity,
      effect: (...args) => this.journal.effect(...args),
      supersedeEffect: (...args) => this.journal.supersedeEffect(...args),
      outcome: (...args) => this.journal.outcome(...args),
      reconcileWorktreeEffect: (...args) =>
        this.effectReconciliation.reconcileWorktreeEffect(...args),
      validArchitect: this.validArchitect.bind(this),
    })
    this.commandsControl = new CommandsControl(this.core, {
      hold: (...args) => this.journal.hold(...args),
      outcome: (...args) => this.journal.outcome(...args),
      canRouteImplementor: (...args) => this.dispatchModule.canRouteImplementor(...args),
      resolveTaskDispatchRoute: (...args) => this.dispatchModule.resolveTaskDispatchRoute(...args),
      assertNoDispatchedDependents: (...args) =>
        this.retainedRepairPreparation.assertNoDispatchedDependents(...args),
      requestRetick: () => {
        this.tickRequested = true
      },
      takeovers: this.takeovers,
      retainedVerificationAborts: this.retainedVerificationAborts,
      parseTransitionPayload: this.repairRecords.parseTransitionPayload.bind(this.repairRecords),
      validArchitect: this.ownership.validArchitect.bind(this.ownership),
    })
    this.commandsScope = new CommandsScope(this.core, {
      feedbackAvailable: (...args) => this.verificationReview.feedbackAvailable(...args),
      continueWithFeedback: (...args) => this.verificationReview.continueWithFeedback(...args),
      validArchitect: this.ownership.validArchitect.bind(this.ownership),
    })
    this.commandsRetained = new CommandsRetained(this.core, {
      assertNoDispatchedDependents: (...args) =>
        this.retainedRepairPreparation.assertNoDispatchedDependents(...args),
      retainedRepairAttemptAccepted: (...args) =>
        this.retainedRepairPreparation.retainedRepairAttemptAccepted(...args),
      retainedAttemptModel: (...args) => this.repairRecords.retainedAttemptModel(...args),
      assertRetainedVerificationScopeAvailable: (...args) =>
        this.retainedVerificationPrep.assertRetainedVerificationScopeAvailable(...args),
      retainedRepairCandidateCurrent: (...args) =>
        this.retainedVerificationPrep.retainedRepairCandidateCurrent(...args),
      retainedVerificationWorkspacePath: (...args) =>
        this.retainedVerificationPrep.retainedVerificationWorkspacePath(...args),
      assertStartupSettlementCurrent: (...args) =>
        this.startupSettlement.assertStartupSettlementCurrent(...args),
      delegatedAgentCapacity: this.delegatedAgentCapacity,
      validArchitect: this.ownership.validArchitect.bind(this.ownership),
    })
    this.commandsRecovery = new CommandsRecovery(this.core, {
      assertTerminalContinuation: (...args) =>
        this.continuationPreparation.assertTerminalContinuation(...args),
      interruptedChecksFor: (...args) => this.planStep.interruptedChecksFor(...args),
      settledStartupEffect: (...args) => this.startupSettlement.settledStartupEffect(...args),
      hasMeaningfulWorkerProgress: (...args) =>
        this.startupSettlement.hasMeaningfulWorkerProgress(...args),
      preparationAllowed: (...args) => this.dispatchModule.preparationAllowed(...args),
      delegatedAgentCapacity: this.delegatedAgentCapacity,
      validArchitect: this.ownership.validArchitect.bind(this.ownership),
    })
    this.commandPipeline = new CommandPipeline(this.core, {
      observePullRequest: options.stackWatchHost?.observePullRequest ?? observePullRequest,
      checkOpenTaskPR: (targetID, allowVerifiedMergedDelivery) =>
        this.checkOpenTaskPR(targetID, allowVerifiedMergedDelivery),
      ensureArchitectOwner: (...args) => this.ownership.ensureArchitectOwner(...args),
      assertSchedulerActive: (...args) => this.sources.assertSchedulerActive(...args),
      cleanupAuditDiagnostics: (...args) => this.cleanupAudit.cleanupAuditDiagnostics(...args),
      assertCombinedVerificationResume: (...args) =>
        this.continuationPreparation.assertCombinedVerificationResume(...args),
      prepareResumeContinuation: (...args) =>
        this.continuationPreparation.prepareResumeContinuation(...args),
      prepareStartupSettlement: (...args) =>
        this.startupSettlement.prepareStartupSettlement(...args),
      prepareAdoption: (...args) => this.adoptionPreparation.prepareAdoption(...args),
      prepareRetainedRepair: (...args) =>
        this.retainedRepairPreparation.prepareRetainedRepair(...args),
      prepareReviewInputReconciliation: (...args) =>
        this.retainedRepairPreparation.prepareReviewInputReconciliation(...args),
      prepareRetainedVerification: (...args) =>
        this.retainedVerificationPrep.prepareRetainedVerification(...args),
      observeRetainedRepairCandidate: (...args) =>
        this.retainedVerificationPrep.observeRetainedRepairCandidate(...args),
      retainedRepairBackgroundProblem: (...args) =>
        this.repairRecords.retainedRepairBackgroundProblem(...args),
      retainedRepairObservation: (...args) => this.repairRecords.retainedRepairObservation(...args),
      retainedRepairWorkerProblem: (...args) =>
        this.repairRecords.retainedRepairWorkerProblem(...args),
      commandRun: (...args) => this.commandsControl.commandRun(...args),
      commandCancel: (...args) => this.commandsControl.commandCancel(...args),
      commandReassign: (...args) => this.commandsControl.commandReassign(...args),
      commandTakeoverSubmit: (...args) => this.commandsControl.commandTakeoverSubmit(...args),
      commandAmendScope: (...args) => this.commandsScope.commandAmendScope(...args),
      commandSendBackDivergence: (...args) => this.commandsScope.commandSendBackDivergence(...args),
      divergenceHold: (...args) => this.commandsScope.divergenceHold(...args),
      commandAdoptDescendant: (...args) => this.commandsRetained.commandAdoptDescendant(...args),
      commandVerifyRetained: (...args) => this.commandsRetained.commandVerifyRetained(...args),
      commandSettleStartup: (...args) => this.commandsRetained.commandSettleStartup(...args),
      commandRequestChanges: (...args) => this.commandsRetained.commandRequestChanges(...args),
      commandRetainedRepair: (...args) => this.commandsRetained.commandRetainedRepair(...args),
      commandReconcile: (...args) => this.commandsRecovery.commandReconcile(...args),
      commandResumeOrRetry: (...args) => this.commandsRecovery.commandResumeOrRetry(...args),
      validArchitect: this.ownership.validArchitect.bind(this.ownership),
      requestTick: this.requestTick,
      wakeScheduler: this.wakeScheduler,
    })
    this.recoveryBundles = new RecoveryBundles({
      store: this.store,
      host: this.host,
      directory: this.directory,
      projectID: this.projectID,
      owner: this.owner,
      now: this.now,
      validArchitect: this.validArchitect.bind(this),
      ensureArchitectOwner: (plan, previous, adopt) =>
        this.ownership.ensureArchitectOwner(plan, previous, adopt),
    })
    this.worktreeCleanup = new WorktreeCleanup({
      adoptionCheckReceiptMatches: (...args) =>
        this.adoptionExecution.adoptionCheckReceiptMatches(...args),
      adoptionCheckInputMatches: (...args) =>
        this.adoptionExecution.adoptionCheckInputMatches(...args),
      backgroundBlockReason: (...args) => this.backgroundBlockReason(...args),
      checkEffectActivity: (...args) => this.checkActivities.checkEffectActivity(...args),
      checkEffectActivityIdentity: (...args) =>
        this.checkActivities.checkEffectActivityIdentity(...args),
      checkActivity: (...args) => this.checkActivities.checkActivity(...args),
      directory: this.directory,
      dataDirectory: this.dataDirectory,
      effect: (...args) => this.journal.effect(...args),
      host: this.host,
      now: (...args) => this.now(...args),
      outcome: (...args) => this.journal.outcome(...args),
      owner: this.owner,
      progress: this.progress,
      projectID: this.projectID,
      store: this.store,
      timed: (name, run) => this.timed(name, run),
    })
    this.adoptionExecution = new AdoptionExecution({
      adoptionArtifactScopeViolations: (...args) =>
        this.adoptionPreparation.adoptionArtifactScopeViolations(...args),
      adoptionWorkerIdle: (...args) => this.adoptionPreparation.adoptionWorkerIdle(...args),
      checkActivity: (...args) => this.checkActivities.checkActivity(...args),
      checkProfile: (revisionID) => this.activeCheckProfile(revisionID),
      adoptionProfile: (adoptionID, workspace) =>
        adoptionProfileInput(this.store.repository, this.directory, workspace, adoptionID),
      conflictingActiveAttempt: (...args) =>
        this.adoptionPreparation.conflictingActiveAttempt(...args),
      currentAdoptionInputFingerprint: (...args) =>
        this.adoptionPreparation.currentAdoptionInputFingerprint(...args),
      dataDirectory: this.dataDirectory,
      directory: this.directory,
      effect: (...args) => this.journal.effect(...args),
      host: this.host,
      missingEvidence: (...args) => this.verificationReview.missingEvidence(...args),
      outcome: (...args) => this.journal.outcome(...args),
      owner: this.owner,
      projectID: this.projectID,
      receipt: (...args) => this.journal.receipt(...args),
      reconcileEffect: (...args) => this.effectReconciliation.reconcileEffect(...args),
      retainedDependencyInstaller: this.retainedDependencyInstaller,
      reviewedAdoptionBaseline: (...args) =>
        this.adoptionPreparation.reviewedAdoptionBaseline(...args),
      startCheckActivity: (...args) => this.checkActivities.startCheckActivity(...args),
      store: this.store,
      validArchitect: this.validArchitect.bind(this),
      verificationTimeoutDefaults: this.verificationTimeoutDefaults,
    })
    this.retainedVerificationExecution = new RetainedVerificationExecution({
      checkActivity: (...args) => this.checkActivities.checkActivity(...args),
      dataDirectory: this.dataDirectory,
      directory: this.directory,
      host: this.host,
      now: (...args) => this.now(...args),
      observeRetainedRepairCandidate: (...args) =>
        this.retainedVerificationPrep.observeRetainedRepairCandidate(...args),
      outcome: (...args) => this.journal.outcome(...args),
      owner: this.owner,
      projectID: this.projectID,
      beforeRetainedCheckBegin: this.beforeRetainedCheckBegin,
      recoverCancelledRetainedChecks: (...args) =>
        this.checkActivities.recoverCancelledRetainedChecks(...args),
      retainedDependencyInstaller: this.retainedDependencyInstaller,
      retainedRepairCandidateCurrent: (...args) =>
        this.retainedVerificationPrep.retainedRepairCandidateCurrent(...args),
      retainedVerificationAborts: this.retainedVerificationAborts,
      retainedVerificationWorkspacePath: (...args) =>
        this.retainedVerificationPrep.retainedVerificationWorkspacePath(...args),
      runVerificationCheck: (...args) => this.checkActivities.runVerificationCheck(...args),
      startCheckActivity: (...args) => this.checkActivities.startCheckActivity(...args),
      store: this.store,
      terminalRetainedVerificationCleanupChecks: this.terminalRetainedVerificationCleanupChecks,
      validArchitect: this.validArchitect.bind(this),
      verificationDeadline: (...args) => this.checkActivities.verificationDeadline(...args),
      verificationTarget: (...args) => this.checkActivities.verificationTarget(...args),
    })
    this.planStep = new PlanStep(this.core, {
      cancelPlan: (...args) => this.commandsControl.cancelPlan(...args),
      advanceAttempt: (...args) => this.attemptAdvance.advanceAttempt(...args),
      architectRoute: (...args) => this.ownership.architectRoute(...args),
      recordArchitectRoute: (...args) => this.ownership.recordArchitectRoute(...args),
      ensureArchitectOwner: (...args) => this.ownership.ensureArchitectOwner(...args),
      cancelCheckActivities: (...args) => this.checkActivities.cancelCheckActivities(...args),
      reconcileCancelledCheckActivities: (...args) =>
        this.checkActivities.reconcileCancelledCheckActivities(...args),
      recoverCancelledRetainedChecks: (...args) =>
        this.checkActivities.recoverCancelledRetainedChecks(...args),
      cancelReservedAttempt: (...args) => this.cancellation.cancelReservedAttempt(...args),
      cancelWorkers: (...args) => this.cancellation.cancelWorkers(...args),
      cancelTaskAttempt: (...args) => this.cancellation.cancelTaskAttempt(...args),
      command: (...args) => this.command(...args),
      continueArchitectRenewal: (...args) => this.renewal.continueArchitectRenewal(...args),
      dispatch: (...args) => this.dispatchModule.dispatch(...args),
      integratedPrerequisiteBaseline: (...args) =>
        this.dispatchModule.integratedPrerequisiteBaseline(...args),
      preparationAllowed: (...args) => this.dispatchModule.preparationAllowed(...args),
      taskDependencyIDs: (...args) => this.dispatchModule.taskDependencyIDs(...args),
      taskDependencyIntegration: (...args) =>
        this.dispatchModule.taskDependencyIntegration(...args),
      finish: (...args) => this.planFinish.finish(...args),
      hold: (...args) => this.journal.hold(...args),
      outcome: (...args) => this.journal.outcome(...args),
      holdAbandonedTakeover: (...args) => this.commandsControl.holdAbandonedTakeover(...args),
      reconcileEffect: (...args) => this.effectReconciliation.reconcileEffect(...args),
      retainedRepairForAttempt: (...args) => this.repairRecords.retainedRepairForAttempt(...args),
      settledStartupEffect: (...args) => this.startupSettlement.settledStartupEffect(...args),
      verify: (...args) => this.verificationReview.verify(...args),
      requestRetick: () => {
        this.tickRequested = true
      },
      adoptionExecution: this.adoptionExecution,
      takeovers: this.takeovers,
      worktreeCleanup: this.worktreeCleanup,
      delegatedAgentCapacity: this.delegatedAgentCapacity,
      validArchitect: this.ownership.validArchitect.bind(this.ownership),
      timed: (name, run) => this.timed(name, run),
    })
    this.renewal = new ArchitectRenewal(this.core, {
      architectPromptHook: this.architectPromptHook,
      ownership: this.ownership,
      sources: {
        inspectArchitectSourcePage: (...args) => this.sources.inspectArchitectSourcePage(...args),
        inspectArchitectSourceSweep: (...args) => this.sources.inspectArchitectSourceSweep(...args),
      },
    })
    this.dispatchModule = new Dispatch(this.core, {
      checkOpenTaskPR: (targetID) => this.checkOpenTaskPR(targetID),
      delegatedAgentCapacity: this.delegatedAgentCapacity,
      modelMappingResolver: this.modelMappingResolver,
      fallowReviewEnabled: this.fallowReviewEnabled,
      fallowGate: () => this.fallowGate(),
      advanceAttempt: (...args) => this.attemptAdvance.advanceAttempt(...args),
      startupRecoveryAuthorization: (...args) =>
        this.startupSettlement.startupRecoveryAuthorization(...args),
      startupRecoveryAuthorityCurrent: (...args) =>
        this.startupSettlement.startupRecoveryAuthorityCurrent(...args),
      journal: this.journal,
    })
    this.workerObservation = new WorkerObservation(this.core, {
      sameModel: (...args) => this.repairRecords.sameModel(...args),
      journal: this.journal,
    })
    this.cleanupAudit = new CleanupAudit(this.core)
    this.attemptAdvance = new AttemptAdvance(this.core, {
      capacity: this.delegatedAgentCapacity,
      releaseWorkerSlot: (attemptID, sessionID) =>
        this.delegatedAgentCapacity.releaseRunnerSlot(attemptID, sessionID),
      autoResumeInterrupted: this.autoResumeInterrupted,
      workerNoProgressWindowMs: this.workerNoProgressWindowMs,
      command: (...args) => this.command(...args),
      prepareWorker: (...args) => this.workerPreparation.prepareWorker(...args),
      publishSettledSubmission: (...args) =>
        this.verificationCandidate.publishSettledSubmission(...args),
      verify: (...args) => this.verificationReview.verify(...args),
      failAttempt: (...args) => this.verificationReview.failAttempt(...args),
      validArchitect: this.validArchitect.bind(this),
      observeUsage: (...args) => this.dispatchModule.observeUsage(...args),
      journal: this.journal,
      workerObservation: this.workerObservation,
    })
    this.cancellation = new Cancellation(this.core, {
      cancelIdleWaitMs: this.cancelIdleWaitMs,
      observeUsage: (...args) => this.dispatchModule.observeUsage(...args),
      journal: this.journal,
      workerObservation: this.workerObservation,
    })
    this.sources = new ArchitectSources(this.core, {
      isStopped: () => this.stopped,
      ownership: this.ownership,
      renewalEvent: (...args) => this.renewal.renewalEvent(...args),
    })
  }
  resumeArchitectOutcome(sessionID: string, messageID: string) {
    return this.outcomeDelivery.resumeQueuedOutcome(sessionID, messageID)
  }

  async checkIdleSubmission(sessionID: string) {
    const bound = completionAssignment(this.store, sessionID)
    if (!bound)
      return (
        (await this.integrationReviews.checkIdleSubmission(sessionID)) ||
        (!this.stopped && this.prDelivery
          ? (await remindPrCheck(this, sessionID, this.prDelivery.signal)) ||
            (await expediteFeedbackFollowUp(this, sessionID, this.now, this.prDelivery.signal))
          : false)
      )
    if (!JSON.parse(bound.policy).inlineChecks || bound.state !== "running") return
    const worker = await this.host.session(sessionID, { messages: true })
    const inputID = finishedSubmissionInput(worker, bound.message_id, (id) =>
      this.workerObservation.matchesWorkerInput(bound, id),
    )
    if (!inputID) return
    this.store.atomic((db) => {
      const current = completionAssignment(this.store, sessionID)
      if (
        current?.id !== bound.id ||
        current.state !== "running" ||
        current.message_id !== bound.message_id ||
        this.store.plan(current.plan_id)?.state !== "running"
      )
        return
      const policy = JSON.parse(current.policy)
      const pending = outstandingResult(db, current, inputID, worker?.turn?.restartInputs)
      if (policy.completionFailureLimit) {
        if (pending && ["checking", "passed", "failed"].includes(pending.row.route_state)) return
      } else if (
        pending &&
        // State alone cannot distinguish a capped route from an ordinary feedback
        // rejection — both are rejected. A terminal legacy route belongs to the
        // scheduler's settlement, not to a reminder that would re-arm the cap.
        (pending.row.state !== "rejected" || pending.row.route_state === "failed")
      )
        return
      if (alreadyReminded(this.store, current)) return
      remindMissingResult(
        this.store,
        this.delegatedAgentCapacity,
        current,
        missingResultReason(
          policy.completionFailureLimit ? (pending?.row.route_state ?? "awaiting_work") : undefined,
        ),
        policy.completionFailureLimit ? pending?.input : undefined,
      )
    })
  }

  async submitTaskResult(
    input: unknown,
    sessionID: string,
    agent: string,
    assistantID: string,
    signal?: AbortSignal,
    nativeCallID = assistantID,
  ) {
    if (input && typeof input === "object" && "actionID" in input) {
      if (agent !== "architect" || !this.validArchitect(await this.host.session(sessionID)))
        throw new Error("Only the bound Architect can complete a PR check action")
      return completePrCheck(
        this,
        PrCheckDecision.parse(input),
        sessionID,
        this.observeCheckPR,
        signal,
      )
    }
    const bound = completionAssignment(this.store, sessionID)
    if (!bound)
      throw new Error("This result requires the current assigned agent, task and native turn")
    const policy = JSON.parse(bound.policy)
    if (policy.agent !== agent || !policy.completionTool)
      throw new Error("This result requires the current assigned agent, task and native turn")
    const role = completionRole(agent)
    const result = completionContracts[role].parse(input)
    const staged = stagedCompletion(bound)
    const commitHandoff = policy.commitHandoff === true
    const workSubmission = "summary" in result
    if (
      !commitHandoff &&
      workSubmission &&
      (result.commitMessage !== undefined ||
        result.commitPaths !== undefined ||
        result.leaveUncommittedPaths !== undefined ||
        result.stagingPolicy !== undefined)
    )
      throw new Error(
        "This existing assignment uses its original completion contract. Commit intended changes before calling its completion tool.",
      )
    let editedWork =
      Boolean(staged && !commitHandoff && workSubmission && bound.artifact) &&
      !(await artifactUnchanged(bound.workspace, bound.artifact!))
    // The worktree read can cross a native restart on the same assignment. Bind the call after it.
    const native = await this.host.completionInput?.(sessionID, assistantID)
    if (
      !native ||
      !assignedSubmissionInput(native, bound.message_id, (id) =>
        this.workerObservation.matchesWorkerInput(bound, id),
      )
    )
      throw new Error("This result requires the current assigned agent, task and native turn")
    const key = {
      operationID: bound.id,
      inputID: native.inputID,
      assistantID,
      callID: nativeCallID,
    }
    const handoffKey = {
      attemptID: bound.id,
      assignmentID: bound.message_id,
      inputID: native.inputID,
    }
    const sameSelection = (selection: CommitHandoffRecord) =>
      selectionStillCurrent(bound.workspace, {
        parent: selection.sourceHead,
        commit: selection.selectedCommit,
        commitPaths: selection.selectedPaths,
        leaveUncommittedPaths: selection.excludedPaths,
      })
    // A worker may submit a correction directly after checks. Recover the selected
    // input from the task, and never re-open a terminal judgment.
    let editedHandoffID: string | undefined
    if (commitHandoff && workSubmission) {
      const prior = this.store.read((db) => {
        const receipt = outstandingResult(db, bound, native.inputID, native.restartInputs)
        return receipt?.row.route_state === "awaiting_packet"
          ? readCommitHandoff(db, { ...handoffKey, inputID: receipt.input })
          : undefined
      })
      if (prior && !prior.terminalEvent) {
        editedHandoffID = prior.handoffID
        editedWork = !(await sameSelection(prior))
      }
    }
    const trace = (event: RoutedCompletionEvent["type"], state: CompletionTransitionState) =>
      recordCompletionTransition(
        this.store,
        bound.plan_id,
        [bound.task_id],
        completionActorID(bound.id, native.inputID),
        event,
        state,
      )
    const admitted = this.store.atomic((db) => {
      const current = completionAssignment(this.store, sessionID)
      if (current?.id !== bound.id || current.message_id !== bound.message_id)
        throw new Error("The task assignment changed")
      const replay = completionCallReply(db, key)
      if (replay) return { kind: "reply", reply: replay } as const
      if (!staged && (!("summary" in result) || typeof result.selfEvaluation !== "string"))
        throw new Error("This assignment requires a summary, selfEvaluation and evidence")
      const receipt = staged
        ? outstandingResult(db, bound, native.inputID, native.restartInputs)
        : undefined
      let row = staged ? receipt?.row : completionRow(db, bound, native.inputID)
      if (receipt && row && ["failed", "passed"].includes(row.route_state)) {
        const reply = submissionReply(
          row.route_state === "failed" && row.verdict
            ? JSON.parse(row.verdict)
            : (row.jev_feedback ?? undefined),
          row,
        )
        const sha =
          commitHandoff &&
          row.route_state === "passed" &&
          readCommitHandoff(db, { ...handoffKey, inputID: receipt.input })?.finalCommit
        return { kind: "reply", reply: sha ? { ...reply, approvedCommit: sha } : reply } as const
      }
      if (receipt && receipt.input !== native.inputID) {
        rebindCompletionRoute(
          db,
          bound.id,
          bound.message_id,
          bound.message_id,
          receipt.input,
          native.inputID,
        )
        row = completionRow(db, bound, native.inputID)
      }
      const canReopen = commitHandoff
        ? row?.route_state === "awaiting_packet" &&
          readCommitHandoff(db, handoffKey)?.handoffID === editedHandoffID
        : row && ["awaiting_packet", "judging"].includes(row.route_state)
      if (staged && editedWork && row && canReopen) {
        const next = advanceRoutedCompletion(row, { type: "WORK_EDITED" })
        trace("WORK_EDITED", next)
        db.query(
          "UPDATE runner_task_results SET state=lz_runner_transition('completion',state,'FAIL'),route_state=?,packet=NULL,jev_feedback=NULL,jev_score=NULL WHERE attempt_id=? AND assignment_id=? AND input_id=?",
        ).run(next.routeState, bound.id, bound.message_id, native.inputID)
        row = completionRow(db, bound, native.inputID)
      }
      if (staged && row && ["awaiting_packet", "judging"].includes(row.route_state)) {
        const selection = commitHandoff ? readCommitHandoff(db, handoffKey) : undefined
        if (commitHandoff && !selection?.checkedCommit)
          throw new Error("The task has no checked commit for self-evaluation")
        // Recover a previously accepted packet across a lost Git acknowledgment.
        const packet = SelfEvaluationPacket.parse(
          selection?.terminalEvent && row.packet ? JSON.parse(row.packet) : result.selfEvaluation,
        )
        if (
          row.route_state === "judging" &&
          row.call_id &&
          !selection?.terminalEvent &&
          (row.call_id !== nativeCallID || row.assistant_id !== assistantID)
        )
          throw new Error("Another self-evaluation is being judged for this input")
        const transition =
          row.route_state === "judging"
            ? undefined
            : advanceRoutedCompletion(row, { type: "SUBMIT_PACKET" })
        if (transition) trace("SUBMIT_PACKET", transition)
        const state = transition?.routeState ?? row.route_state
        db.query(
          "UPDATE runner_task_results SET route_state=?,packet=?,assistant_id=?,call_id=? WHERE attempt_id=? AND assignment_id=? AND input_id=?",
        ).run(
          state,
          JSON.stringify(packet),
          assistantID,
          nativeCallID,
          bound.id,
          bound.message_id,
          native.inputID,
        )
        return {
          kind: "packet",
          selection,
          packet,
          work: JSON.parse(row.result ?? "{}"),
          checked: JSON.parse(row.verdict ?? "{}"),
          previousScore: row.jev_score ?? undefined,
        } as const
      }
      if (!("summary" in result))
        throw new Error(
          "Submit the work and its evidence before supplying a self-evaluation packet",
        )
      if (
        row?.state === "checking" &&
        row.call_id === nativeCallID &&
        row.assistant_id === assistantID
      )
        return { kind: "checks" } as const
      if (policy.inlineChecks && checkingInput(db, bound))
        throw new Error("Another submission is checking this assignment")
      observeCompletion(this.store, db, bound, native.inputID, {
        type: policy.inlineChecks ? "CHECK" : "SUBMIT",
        result: JSON.stringify(result),
        assistantID,
        callID: nativeCallID,
      })
      if (policy.inlineChecks) {
        this.store.record(bound.plan_id, bound.task_id, "SUBMISSION_CHECKS_STARTED", {
          attemptID: bound.id,
          messageID: bound.message_id,
          inputID: native.inputID,
          assistantID,
        })
        return { kind: "checks" } as const
      }
      return {
        kind: "reply",
        reply: {
          status: "submitted",
          next: "End the turn. Runtime will observe settlement and run acceptance checks.",
        },
      } as const
    })
    if (admitted.kind === "reply") return admitted.reply
    this.wakeScheduler?.()
    if (admitted.kind === "checks")
      return awaitSubmissionChecks(
        this.store,
        bound,
        native.inputID,
        assistantID,
        () => this.stopped,
        key,
        signal,
      )
    const judge = async () => {
      const selection = admitted.selection
      const changed = async () => {
        if (selection) return !(await sameSelection(selection))
        return !bound.artifact || !(await artifactUnchanged(bound.workspace, bound.artifact))
      }
      const finish = async (
        event: "WORK_EDITED" | "JEV_INTERRUPTED" | "JEV_ACCEPTED" | "JEV_REQUESTED_REVISION",
        feedback?: string,
        score?: number,
      ) => {
        const validate = (db: Database, liveInput: string | undefined) => {
          const current = completionAssignment(this.store, sessionID)
          const row = completionRow(db, bound, native.inputID)
          if (
            liveInput !== key.inputID ||
            current?.id !== bound.id ||
            current.message_id !== bound.message_id ||
            row?.route_state !== "judging" ||
            row.call_id !== key.callID ||
            row.assistant_id !== assistantID
          )
            throw new Error("The judged packet no longer belongs to the active input")
          return row
        }
        const observed = await this.host.completionInput?.(sessionID, assistantID)
        let approvedCommit: string | undefined
        if (selection) {
          const intent = this.store.atomic((db) => {
            const replay = completionCallReply(db, key)
            if (replay) return { replay }
            const row = validate(db, observed?.inputID)
            const handoff = readCommitHandoff(db, handoffKey)
            if (!handoff?.checkedCommit || handoff.handoffID !== selection.handoffID)
              throw new Error("The checked candidate has changed")
            if (handoff.terminalEvent) return { handoff }
            if (event !== "JEV_ACCEPTED" && event !== "JEV_REQUESTED_REVISION") return
            if (advanceRoutedCompletion(row, { type: event }).routeState !== "passed") return
            // Commit the judgment before Git. Competing retries adopt the recorded decision.
            return {
              handoff: updateCommitHandoff(db, handoffKey, {
                terminalEvent: event,
                terminalFeedback: feedback ?? null,
                terminalScore: score ?? null,
              })!,
            }
          })
          if (intent?.replay) return intent.replay
          if (intent?.handoff) {
            const decision = intent.handoff
            event = decision.terminalEvent!
            feedback = decision.terminalFeedback ?? undefined
            score = decision.terminalScore ?? undefined
            try {
              const final = await finalizeCommit({
                directory: bound.workspace,
                handoffID: decision.handoffID,
                sourceParent: decision.sourceHead,
                checkedCommit: decision.checkedCommit!,
                message: decision.commitMessage ?? "chore: apply scoped automatic fixes",
              })
              approvedCommit = final.commit
            } catch (error) {
              return {
                status: "commit-pending",
                feedback: errorText(error),
                next: "The checked candidate and judgment are saved. Resolve the Git error and retry the completion tool.",
              }
            }
          }
        }
        const live = approvedCommit
          ? await this.host.completionInput?.(sessionID, assistantID)
          : observed
        return this.store.atomic((db) => {
          const replay = completionCallReply(db, key)
          if (replay) return replay
          const row = validate(db, live?.inputID)
          const next = advanceRoutedCompletion(row, { type: event })
          trace(event, next)
          const edited = event === "WORK_EDITED"
          const state = edited ? lifecycleTransition("completion", row.state, "FAIL") : row.state
          db.query(
            `UPDATE runner_task_results SET state=?,route_state=?,failure_count=?,jev_feedback=?,jev_score=?,
            packet=CASE WHEN ? THEN NULL ELSE packet END, verdict=CASE WHEN ? THEN ? ELSE verdict END,
            result=CASE WHEN ? THEN ? ELSE result END WHERE attempt_id=? AND assignment_id=? AND input_id=?`,
          ).run(
            state,
            next.routeState,
            next.failureCount,
            feedback ?? null,
            event === "JEV_INTERRUPTED" ? row.jev_score : (score ?? null),
            edited ? 1 : 0,
            edited ? 1 : 0,
            JSON.stringify(feedback),
            next.routeState === "passed" ? 1 : 0,
            JSON.stringify({ ...admitted.work, selfEvaluation: admitted.packet }),
            bound.id,
            bound.message_id,
            native.inputID,
          )
          if (approvedCommit) {
            const checked = admitted.checked
            const verdict = {
              ...checked,
              checkedCommit: checked.artifact.commit,
              artifact: { ...checked.artifact, commit: approvedCommit, identity: approvedCommit },
              outcome: { ...checked.outcome, artifact: approvedCommit },
            }
            updateCommitHandoff(db, handoffKey, { finalCommit: approvedCommit })
            db.query(
              "UPDATE runner_task_results SET verdict=? WHERE attempt_id=? AND assignment_id=? AND input_id=?",
            ).run(JSON.stringify(verdict), bound.id, bound.message_id, native.inputID)
            db.query("UPDATE runner_attempts SET artifact=? WHERE id=?").run(
              approvedCommit,
              bound.id,
            )
            db.query("UPDATE runner_nodes SET artifact=? WHERE plan_id=? AND task_id=?").run(
              approvedCommit,
              bound.plan_id,
              bound.task_id,
            )
          }
          const reply = submissionReply(feedback, {
            route_state: next.routeState,
            failure_count: next.failureCount,
            failure_limit: next.failureLimit,
          })
          return recordCompletionReply(
            db,
            key,
            approvedCommit ? { ...reply, approvedCommit } : reply,
          )
        })
      }
      if (selection?.terminalEvent)
        return finish(
          selection.terminalEvent,
          selection.terminalFeedback ?? undefined,
          selection.terminalScore ?? undefined,
        )
      if (await changed())
        return finish(
          "WORK_EDITED",
          "The work changed after checks passed. Submit the work again to run its mechanical checks.",
        )
      let judgment: Awaited<ReturnType<CompletionJevJudge>>
      try {
        judgment = this.completionJevJudge
          ? await this.completionJevJudge({
              role,
              packet: admitted.packet,
              evidence: { work: admitted.work, checks: admitted.checked },
              previousScore: admitted.previousScore,
              signal,
            })
          : { accepted: true, feedback: "Architect decides. The packet is available for handoff." }
      } catch (error) {
        return finish(
          "JEV_INTERRUPTED",
          `Jev could not complete this review: ${errorText(error)}. Submit the packet again.`,
        )
      }
      if (await changed())
        return finish(
          "WORK_EDITED",
          "The work changed during Jev review. Submit the work again to run its mechanical checks.",
        )
      return finish(
        judgment.accepted ? "JEV_ACCEPTED" : "JEV_REQUESTED_REVISION",
        judgment.feedback,
        judgment.score,
      )
    }
    const pendingKey = JSON.stringify(key)
    const pending = this.pendingCompletionJudgments.get(pendingKey)
    if (pending) return pending
    const operation = judge().finally(() => this.pendingCompletionJudgments.delete(pendingKey))
    this.pendingCompletionJudgments.set(pendingKey, operation)
    return operation
  }

  get directory() {
    return this.store.repository.projectDirectory
  }

  private identityStamping: Promise<void> | undefined
  private identityStampedAt = Number.NEGATIVE_INFINITY
  private notesConfigured = false

  stampIdentity(force = false): Promise<void> {
    if (this.identityStamping) return this.identityStamping
    if (!force && this.now() - this.identityStampedAt < 30_000) return Promise.resolve()
    this.identityStampedAt = this.now()
    const running: Promise<void> = sectionAsync("stampIdentity", async () => {
      try {
        if (!this.notesConfigured) {
          await ensureNotesConfig(this.directory)
          this.notesConfigured = true
        }
        await stampChangeIdentity(
          {
            read: (run) => this.store.repository.read(run),
            write: (run) => this.store.repository.atomic(run),
          },
          this.directory,
          { projectDirectory: this.directory },
        )
      } catch {
        // Identity is derived, additive data; the next call repairs any gap.
      }
    }).finally(() => {
      if (this.identityStamping === running) this.identityStamping = undefined
    })
    this.identityStamping = running
    return running
  }
  get dataDirectory() {
    return join(dirname(this.store.repository.path), "runner")
  }

  /** The profile for a check run: a verify effect's pinned revision, else the active one. */
  private activeCheckProfile(revisionID?: number) {
    const active =
      revisionID === undefined
        ? activeProfile(this.store.repository, this.directory)
        : profileRevisionByID(this.store.repository, revisionID)
    return active ? checkRunProfile(active) : undefined
  }

  async command(input: unknown, caller: string): Promise<unknown> {
    return this.commandPipeline.runCommand(input, caller, false)
  }

  /** `lz-integration-review`: the Architect's control of managed Auditor reviews. */
  async integrationReview(input: unknown, caller: string): Promise<unknown> {
    const result = await this.integrationReviews.execute(input, caller)
    this.wakeScheduler?.()
    return result
  }

  /** Install the project's configured Jev transport after plugin settings are available. */
  setCommentJudge(judge: import("./pr-delivery/comment-triage.ts").CommentJudge) {
    this.prDelivery?.setCommentJudge(judge)
  }

  setImplementorJudge(judge: import("./implementor-routing.ts").ImplementorJudge) {
    this.dispatchModule.implementorJudge = judge
  }

  setCompletionJevJudge(judge: CompletionJevJudge | undefined) {
    this.completionJevJudge = judge
    this.integrationReviews.setJevJudge(judge)
  }

  setPrReviewActionHandler(handler: TaskRuntimeOptions["onPrReviewAction"]): void {
    this.prReviewActionHandler = handler
  }

  /** `lz-report-integration-review`: the typed report of a managed review session. */
  async integrationReviewReport(
    input: unknown,
    sessionID: string,
    assistantID?: string,
    callID?: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const result = await this.integrationReviews.report(
      input,
      sessionID,
      assistantID,
      callID,
      signal,
    )
    this.wakeScheduler?.()
    return result
  }

  /**
   * Admission is the scheduler's act, not an Architect command: a plan is
   * admitted when it is submitted or started, whoever submitted it.
   */
  private admitPlan(plan: PlanRow, requestID: string) {
    return this.commandPipeline.runCommand(
      { requestID, planID: plan.id, action: "run" },
      plan.owner,
      true,
    )
  }

  /**
   * `lz-request-handoff`: one blocking call that tells the worker, waits for its handoff within
   * the window, stops it and returns the handoff. A repeated call with the same requestID joins
   * the same takeover; the scheduler finishes one whose call was cut short.
   */
  takeover(input: unknown, caller: string, signal?: AbortSignal): Promise<TakeoverResult> {
    return this.takeovers.run(input as never, caller, signal)
  }

  /** `lz-takeover-handoff`: the worker's slim handoff for an open takeover; never rejected for shape. */
  takeoverHandoff(input: unknown, sessionID: string) {
    return this.takeovers.recordWorkerHandoff(input, sessionID)
  }

  /**
   * Submitting a plan admits it: the scheduler runs its tasks with no separate
   * Architect `run`. Base-commit and model-route preflight stay in admission.
   * A plan is saved as a draft only when the Architect explicitly asks.
   */
  /** The base the audit of the attempt running in `sessionID` measures from; none for other sessions. */
  attemptBaseForSession(sessionID: string): string | undefined {
    const row = this.store.read((db) =>
      db
        .query<{ plan_id: string; id: string }, [string]>(
          "SELECT plan_id,id FROM runner_attempts WHERE session_id=?",
        )
        .get(sessionID),
    )
    const attempt = row && this.store.attempts(row.plan_id).find((a) => a.id === row.id)
    return attempt ? this.verificationReview.taskChainBase(attempt) : undefined
  }

  /** The refusal to queue work while the review is on and the project has no Fallow config. */
  fallowGate() {
    return fallowConfigGate({
      enabled: this.fallowReviewEnabled,
      directory: this.directory,
      repository: this.store.repository,
    })
  }

  private assertManualStartActive() {
    if (this.stopped) throw new Error("Scheduler registration was disposed")
  }

  async creatorPlanWorkspace(sessionID: string) {
    return capturePlanWorkspace(await this.host.session(sessionID), this.projectID, this.directory)
  }

  private async createManualStartPlan(input: StartTaskInput, task: TaskSpec) {
    const refused = await this.fallowGate()
    this.assertManualStartActive()
    if (refused) throw new FallowConfigRequiredError(refused)
    if (task.status !== "submitted") throw new Error("Task cannot be started")
    if (task.provenance.startingRevision.kind !== "git")
      throw new Error("Task has no committed starting revision")
    const creator = await this.creatorPlanWorkspace(input.sessionID)
    this.assertManualStartActive()
    const receipt = this.store.submit(
      taskStartPlanInput(task, creator.observation.head),
      task.provenance.sessionID,
      this.verificationTimeoutDefaults,
      { ...creator.binding, sourceMode: "home-head" },
    )
    return this.store.plan(receipt.planID)!
  }

  private async createOperatorStartPlan(
    input: OperatorStartInput,
    task: TaskSpec,
    signal?: AbortSignal,
  ): Promise<{ plan: PlanRow } | TaskStartSourceRequired> {
    const initialSource = await operatorStartSource(this.directory, task, input.source)
    this.assertManualStartActive()
    signal?.throwIfAborted()
    if (!initialSource) return chooseTaskStartSource(this.directory)

    const refused = await this.fallowGate()
    this.assertManualStartActive()
    signal?.throwIfAborted()
    if (refused) throw new FallowConfigRequiredError(refused)
    // Fallow does async I/O. Capture the same choice again immediately before saving it.
    const source = await operatorStartSource(this.directory, task, input.source)
    this.assertManualStartActive()
    signal?.throwIfAborted()
    if (!source) return chooseTaskStartSource(this.directory)
    if (task.status !== "submitted") throw new Error("Task cannot be started")
    const isolated = input.source?.kind === "branch"
    const receipt = this.store.submit(
      {
        ...taskStartPlanInput(task, source.observation.head),
        ...(isolated ? { workspaceMode: "isolated" } : {}),
      },
      task.provenance.sessionID,
      this.verificationTimeoutDefaults,
      input.source?.kind === "root"
        ? { ...source.binding, sourceMode: "confirmed-root" }
        : source.binding,
      isolated ? { startBranch: `lazers/task-${task.id}` } : {},
    )
    return { plan: this.store.plan(receipt.planID)! }
  }

  submitPlan(input: unknown, owner: string, beforeCommit?: PlanSubmitCommit) {
    return this.operations.run(() => this.submitPlanNow(input, owner, beforeCommit))
  }

  private async submitPlanNow(input: unknown, owner: string, beforeCommit?: PlanSubmitCommit) {
    const refused = await this.fallowGate()
    if (refused) return refused
    const submission = PlanSubmissionInput.parse(
      withProjectWorkspaceMode(input, this.store.repository, this.directory),
    )
    // Finish a never-dispatched cancellation before a new submission claims its tasks.
    // Store.submit still decides request replay and ownership, including during an active tick.
    if (!this.tickPromise) {
      const taskIDs = submission.nodes.map((node) => node.taskID)
      const pendingNeverDispatchedCancellation = this.store.read((db) =>
        db
          .query(
            `SELECT 1 FROM runner_nodes n
             JOIN runner_plans p ON p.id=n.plan_id
             WHERE n.task_id IN (${taskIDs.map(() => "?").join(",")})
               AND p.state='cancelling'
               AND NOT EXISTS (
                 SELECT 1 FROM runner_attempts a
                 WHERE a.plan_id=n.plan_id AND a.task_id=n.task_id
               )
               AND NOT EXISTS (
                 SELECT 1 FROM runner_commands c
                 WHERE c.project_directory=? AND c.request_id=?
               )
             LIMIT 1`,
          )
          .get(...taskIDs, this.store.repository.projectDirectory, submission.requestID),
      )
      if (pendingNeverDispatchedCancellation) await this.tick()
    }
    const { binding, observation } = await this.creatorPlanWorkspace(owner)
    const baseCommit = submission.baseCommit ?? observation.head
    if (
      (await gitAsync(binding.directory, ["rev-parse", "--verify", `${baseCommit}^{commit}`])) !==
      baseCommit
    )
      throw new Error("The selected plan baseline is not a commit in the creator workspace")
    const receipt = this.store.submit(
      { ...submission, baseCommit },
      owner,
      this.verificationTimeoutDefaults,
      {
        ...binding,
        sourceMode: baseCommit === observation.head ? "home-head" : "explicit-baseline",
      },
      {},
      beforeCommit,
    )
    const plan = this.store.plan(receipt.planID)
    if (!plan || plan.state !== "draft" || explicitDraft(plan)) return receipt
    const admission = await this.admitPlan(plan, `submit-admit:${plan.id}`)
    await this.requestTick()
    if (
      admission &&
      typeof admission === "object" &&
      "status" in admission &&
      admission.status === "blocked"
    )
      return {
        ...receipt,
        status: "submitted",
        admitted: false,
        ...("reason" in admission && typeof admission.reason === "string"
          ? { reason: admission.reason }
          : {}),
      }
    return { ...receipt, status: "submitted", admitted: true }
  }

  startTask(input: StartTaskInput): Promise<StartTaskResult> {
    return this.operations.run(() => this.startTaskNow(input))
  }

  /** Authenticated server operator entry; does not borrow any session's permission identity. */
  async startTaskOperator(
    input: OperatorStartInput,
    signal?: AbortSignal,
  ): Promise<StartTaskResult | TaskStartSourceRequired> {
    return this.operations.run(() => {
      signal?.throwIfAborted()
      const parsed = OperatorStartInput.parse(input)
      if (physicalWorkspaceKey(parsed.target.directory) !== physicalWorkspaceKey(this.directory))
        throw new Error("Operator Start is addressed to another checkout")
      if (projectForDirectory(this.store.repository, this.directory)?.key !== parsed.target.key)
        throw new Error("Operator Start is addressed to another registered project")
      return this.startTaskNow(parsed, signal)
    })
  }

  /** Resolve the live caller and the exact task before considering an execution. */
  private async startableTask(
    input: Pick<StartTaskInput, "taskID" | "revision"> & { sessionID?: string },
  ): Promise<TaskSpec> {
    this.assertManualStartActive()
    if (input.sessionID !== undefined) {
      const actor = await this.host.session(input.sessionID)
      this.assertManualStartActive()
      if (actor?.projectID !== this.projectID)
        throw new Error("Start requires a live session in this project")
      if (actor.archived) throw new ArchivedSessionError()
    }

    const task = this.store.repository.get(input.taskID)
    if (
      !task ||
      task.provenance.projectDirectory !== this.directory ||
      task.provenance.projectID !== this.projectID
    )
      throw new Error("Task is not available in this project")
    if (task.revision !== input.revision) throw new Error("Stale task revision")
    if (this.store.repository.taskDisposition(task.id))
      throw new Error("Task has been retired; inspect its disposition")
    return task
  }

  /** Reuse an execution, or validate a manual Start's native route before creating one. */
  private async startExecution(task: TaskSpec) {
    let existing = this.store.execution(task.id)
    // Read the native implementor selection, not the Architect's model. A plan
    // already carrying an explicit route keeps that route unchanged.
    let workerModel: ModelPolicy | undefined
    if (!existing) {
      workerModel = await this.host.workerModel?.()
      this.assertManualStartActive()
      existing = this.store.execution(task.id)
      if (
        !existing &&
        !workerModel &&
        !this.dispatchModule.canRouteImplementor("implementor", task.id)
      )
        assertTaskPersonaForManualStart(task)
    }
    return existing
  }

  private startTaskNow(input: StartTaskInput): Promise<StartTaskResult>
  private startTaskNow(
    input: OperatorStartInput,
    signal?: AbortSignal,
  ): Promise<StartTaskResult | TaskStartSourceRequired>
  private async startTaskNow(
    input: StartTaskInput | OperatorStartInput,
    signal?: AbortSignal,
  ): Promise<StartTaskResult | TaskStartSourceRequired> {
    const task = await this.startableTask(input)
    this.assertManualStartActive()
    const existing = await this.startExecution(task)
    this.assertManualStartActive()
    signal?.throwIfAborted()
    if (existing) return this.startExistingTaskPlan(task.id, existing)
    const result =
      "sessionID" in input
        ? { plan: await this.createManualStartPlan(input, task) }
        : await this.createOperatorStartPlan(input, task, signal)
    if ("status" in result) return result
    return this.admitTaskStart(task.id, result.plan, "started")
  }

  private async startExistingTaskPlan(
    taskID: string,
    execution: NonNullable<ReturnType<RunnerStore["execution"]>>,
  ): Promise<StartTaskResult> {
    const plan = this.store.plan(execution.planID)!
    if (["queued", "ready"].includes(execution.state)) {
      if (plan.state === "draft") return this.admitTaskStart(taskID, plan, "existing")
      if (plan.state === "running") await this.requestTick()
    }
    return { status: "existing", planID: plan.id, state: this.store.execution(taskID)!.state }
  }

  private async admitTaskStart(taskID: string, plan: PlanRow, status: StartTaskResult["status"]) {
    if (plan.state === "draft") await this.admitPlan(plan, `task-start-run:${taskID}:1`)
    this.assertManualStartActive()
    await this.requestTick()
    this.assertManualStartActive()
    const execution = this.store.execution(taskID)
    if (!execution) throw new Error("Runtime did not record task execution")
    return {
      status,
      planID: execution.planID,
      state: execution.state,
    }
  }

  private taskStartID(plan: PlanRow): string | undefined {
    try {
      const body = PlanInput.parse(JSON.parse(plan.body))
      const taskID = body.nodes.length === 1 ? body.nodes[0]?.taskID : undefined
      return taskID && body.requestID === taskStartRequestID(taskID) ? taskID : undefined
    } catch {
      return undefined
    }
  }

  private validArchitect(session: HostSession | null | undefined): session is HostSession {
    return this.ownership.validArchitect(session)
  }

  observeArchitectPrompt(...args: Parameters<ArchitectSources["observeArchitectPrompt"]>) {
    return this.sources.observeArchitectPrompt(...args)
  }

  observeArchitectSourceEvent(
    ...args: Parameters<ArchitectSources["observeArchitectSourceEvent"]>
  ) {
    const [sessionID, type] = args
    if (
      !this.stopped &&
      this.prDelivery &&
      sessionID &&
      (type === "form.replied" || type === "form.cancelled") &&
      wakeReviewActionsAfterForm(this.store.repository, sessionID, this.now())
    )
      this.wakeScheduler?.()
    return this.sources.observeArchitectSourceEvent(...args)
  }

  private get sourceResyncPending() {
    return this.sources.sourceResyncPending
  }

  flushSourceInvalidations(...args: Parameters<ArchitectSources["flushSourceInvalidations"]>) {
    return this.sources.flushSourceInvalidations(...args)
  }

  recordArchitectContinuity(...args: Parameters<ArchitectSources["recordArchitectContinuity"]>) {
    return this.sources.recordArchitectContinuity(...args)
  }

  inspectArchitectSourceMessages(
    ...args: Parameters<ArchitectSources["inspectArchitectSourceMessages"]>
  ) {
    return this.sources.inspectArchitectSourceMessages(...args)
  }

  async tick() {
    if (this.stopped) return
    if (this.tickPromise) {
      this.tickRequested = true
      await this.tickPromise
      if (this.tickRequested && !this.stopped) {
        this.tickRequested = false
        await this.tick()
      }
      return
    }
    const current = sectionAsync("tick", () => this.runTick())
    this.tickPromise = current
    try {
      await current
    } finally {
      if (this.tickPromise === current) this.tickPromise = undefined
      if (this.tickRequested && !this.stopped) {
        this.tickRequested = false
        await this.tick()
      }
    }
  }

  private async checkOpenTaskPR(targetID: string, allowVerifiedMergedDelivery = false) {
    const delivery = await this.reconcileTaskPR(targetID)
    const observed = delivery.observation
    if (observed?.state === "CLOSED")
      throw new Error(
        `PR #${delivery.pullRequestNumber} is closed. Reopen it on GitHub or plan a new landing task.`,
      )
    if (
      observed?.state === "MERGED" &&
      (!allowVerifiedMergedDelivery || delivery.state !== "merged")
    )
      throw new Error(
        `PR #${delivery.pullRequestNumber} already merged. Plan any further work on a new landing task.`,
      )
  }

  async reconcileTaskPR(targetID: string, signal?: AbortSignal) {
    if (!this.prDelivery) throw new Error("PR delivery reconciliation is not configured")
    return this.prDelivery.reconcileTaskPR(targetID, signal)
  }

  async replanTaskPR(input: ReplanTaskPRInput) {
    if (!this.prDelivery) throw new Error("PR delivery reconciliation is not configured")
    return this.prDelivery.replanTaskPR(input)
  }

  private async reconcilePlan(
    planID: string,
    fence: number,
    phase: "step" | "cleanup" | "delivery",
    run: () => void | Promise<void>,
  ) {
    const timing = new Map<string, number>()
    this.reconcileTiming = timing
    const started = this.now()
    try {
      await sectionAsync("tick:plan", async () => run())
    } catch (error) {
      this.store.fenced(this.owner, fence, () => {
        if (!this.store.plan(planID)) return
        this.store.recordOnce(planID, null, `PLAN_${phase.toUpperCase()}_FAILED`, {
          error: safeText(errorText(error), privacyStats()),
        })
      })
    } finally {
      this.reconcileTiming = undefined
      this.recordSlowReconcile(planID, phase, this.now() - started, timing, fence)
    }
  }

  /** Time an awaited host or runtime call inside the plan reconcile in progress. */
  private async timed<T>(name: string, run: () => Promise<T>): Promise<T> {
    const timing = this.reconcileTiming
    const started = this.now()
    try {
      return await sectionAsync(name, run)
    } finally {
      if (timing) timing.set(name, (timing.get(name) ?? 0) + (this.now() - started))
    }
  }

  /** Diagnostics only: a journal record, never a state change, and never a failure. */
  private recordSlowReconcile(
    planID: string,
    phase: "step" | "cleanup" | "delivery",
    ms: number,
    timing: Map<string, number>,
    fence: number,
  ) {
    if (ms <= SLOW_RECONCILE_MS || this.slowRecorded.has(`${planID}:${phase}`)) return
    this.slowRecorded.add(`${planID}:${phase}`)
    const sections = [...timing]
      .map(([name, sectionMs]) => ({ name, ms: sectionMs }))
      .sort((left, right) => right.ms - left.ms)
      .slice(0, 8)
    try {
      this.store.fenced(this.owner, fence, () => {
        if (this.store.plan(planID))
          this.store.record(planID, null, "PLAN_STEP_SLOW", { ms, phase, sections })
      })
    } catch {
      // Timing facts never affect scheduling.
    }
  }

  private async runTick() {
    this.slowRecorded.clear()
    this.running = true
    let heartbeat: ReturnType<typeof sharedScheduler.register> | undefined
    try {
      const fence = section("tick:claim", () => this.store.claim(this.owner))
      if (fence === null) {
        // Another owner's lease is still live. Come back when it lapses rather than a full interval later.
        this.wakeScheduler?.(this.store.leaseRetryDelayMs(this.now()))
        return
      }
      if (this.sourceResyncPending) this.observeArchitectSourceEvent()
      section("tick:flushSourceInvalidations", () => this.flushSourceInvalidations())
      let heartbeatFailed = false
      let heartbeatError: unknown
      heartbeat = sharedScheduler.register(
        JSON.stringify(["lease", this.owner, fence]),
        {
          intervalMs: 10000,
          run: () => {
            this.store.renew(this.owner, fence)
          },
          onError: (error) => {
            heartbeatFailed = true
            heartbeatError = error
          },
        },
        10000,
      )
      // A lease only selects a reconciler; it never proves an old side effect stopped.
      for (const renewal of section("tick:architectRenewals", () =>
        this.store.architectRenewalsNeedingRecovery(),
      )) {
        try {
          await sectionAsync("tick:continueArchitectRenewal", () =>
            this.renewal.continueArchitectRenewal(renewal, fence),
          )
        } catch (error) {
          // A recorded native recovery failure stays retryable without blocking
          // dispatch for plans outside that renewal.
          this.store.fenced(this.owner, fence, () => {
            const recordedFailure = this.store.architectRenewal(renewal.id)
            if (
              recordedFailure?.state !== renewal.state ||
              recordedFailure.error !== errorText(error)
            )
              throw error
          })
        }
      }
      if (heartbeatFailed) throw heartbeatError
      await sectionAsync("tick:reconcileArchitectSources", () =>
        this.sources.reconcileArchitectSources(fence),
      )
      const retainedOperations = section("tick:activeRetained", () =>
        this.store.read((db) => activeRetainedVerifications(db, this.directory)),
      )
      for (const operation of retainedOperations) {
        if (this.retainedVerificationRuns.has(operation.id)) continue
        const id = `retained-advance:${operation.id}`
        const key = verificationActivityKey(this.store.repository.path, id)
        const identity = fingerprint({ operationID: operation.id })
        const { activity } = startVerificationActivity({
          databasePath: this.store.repository.path,
          key,
          identity,
          owner: this.owner,
          metadata: {
            kind: "retained-advance",
            projectDirectory: this.directory,
            planID: operation.planID,
            taskID: operation.taskID,
            attemptID: operation.attemptID,
            operationID: operation.id,
          },
          run: async (signal) => {
            try {
              await this.retainedVerificationExecution.advanceRetainedVerification(
                operation,
                fence,
                signal,
              )
            } catch (error) {
              if (!signal.aborted)
                await this.retainedVerificationExecution.failRetainedVerification(
                  operation,
                  errorText(error),
                  fence,
                )
              throw error
            }
          },
        })
        const running = activity.promise
        this.retainedVerificationRuns.set(operation.id, running)
        const finished = () => {
          if (this.retainedVerificationRuns.get(operation.id) === running)
            this.retainedVerificationRuns.delete(operation.id)
          forgetVerificationActivity(key, identity)
        }
        void running.then(finished, finished)
      }
      // Before plans are stepped, so a step never meets a review's unsettled worktree effect.
      await sectionAsync("tick:integrationReviews", () => this.integrationReviews.advanceAll(fence))
      void sectionAsync("tick:publication", async () => {
        await this.publication?.tick()
      }).catch(() => this.wakeScheduler?.(15_000))
      void sectionAsync("tick:stackWatch", async () => {
        await this.stackWatch?.tick()
      }).catch(() => this.wakeScheduler?.(15_000))
      void sectionAsync("tick:prDelivery", async () => {
        await this.prDelivery?.tick()
      }).catch(() => this.wakeScheduler?.(15_000))
      await sectionAsync("tick:reconcileTerminalRetained", () =>
        this.retainedVerificationExecution.reconcileTerminalRetainedVerifications(fence),
      )
      await sectionAsync("tick:settleStaleAttempts", () =>
        this.attemptAdvance.settleStaleAttempts(fence),
      )
      // Accepted plans are outside regular execution. Settle separately landed plans
      // before sending a closeout reminder or stepping any dependent plan.
      if (this.prDelivery)
        for (const { id } of this.store.runnablePlans(new Set(), ["accepted"]))
          await this.reconcilePlan(id, fence, "step", async () => {
            settleTaskDeliveredPlan(this.store, id, this.owner, fence)
          })
      for (const planID of section("tick:closeoutReviewPlanIDs", () =>
        this.store.closeoutReviewPlanIDs(),
      )) {
        const plan = this.store.plan(planID)!
        this.journal.outcome(
          planID,
          {
            status: plan.state,
            artifact: plan.artifact,
            reason: plan.reason,
            closeoutReminder: true,
          },
          true,
        )
      }
      await sectionAsync("tick:fallowConfigHolds", () =>
        this.queueReview.releaseFallowConfigHolds(fence),
      )
      const waits: Parameters<QueueReview["requestQueueReview"]>[0] = []
      let closeoutDelivered = false
      for (const candidate of section("tick:runnablePlans", () =>
        this.store.runnablePlans(terminal),
      )) {
        if (!closeoutDelivered && candidate.queue_rank === 0) {
          await this.outcomeDelivery.deliver(fence, true)
          closeoutDelivered = true
        }
        // Terminal cleanup plans are handled below by the stamped cleanup path. Stepping them
        // here would reload their full plans and effect histories on every idle tick.
        if (candidate.state === "cleanup-blocked" || candidate.state === "cancelled") continue
        await this.reconcilePlan(candidate.id, fence, "step", async () => {
          // The body is read only for the plan being stepped, never for the whole candidate list.
          let plan = this.store.plan(candidate.id)
          if (!plan) return
          if (plan.state === "draft") {
            // Only an explicit draft waits. Every other draft is admitted: the request is the authorization.
            if (explicitDraft(plan)) return
            const taskID = this.taskStartID(plan)
            await this.admitPlan(
              plan,
              taskID ? `task-start-run:${taskID}:1` : `submit-admit:${plan.id}`,
            )
            plan = this.store.plan(plan.id)!
          }
          // A live retained verification owns the stopped plan until it records pass or fail.
          if (
            plan.state !== "cancelling" &&
            this.store.read((db) => activeRetainedVerifications(db, this.directory, plan.id))
              .length > 0
          )
            return
          const wait = await sectionAsync("tick:step", () => this.planStep.step(plan, fence))
          if (wait) waits.push(wait)
        })
        if (heartbeatFailed) throw heartbeatError
      }
      await sectionAsync("tick:queueReview", () =>
        this.queueReview.requestQueueReview(waits, fence),
      )
      // Worktree cleanup of cancelled and blocked plans holds no dispatch reservation, so it runs
      // after the plans that can make progress: a slow removal delays only itself.
      const terminalCleanupPlanIDs = section("tick:terminalCleanupPlanIDs", () =>
        this.store.terminalCleanupPlanIDs(),
      )
      for (const planID of terminalCleanupPlanIDs) {
        await this.reconcilePlan(planID, fence, "cleanup", async () => {
          const facts = this.worktreeCleanup.cleanupFacts(planID)
          const state = facts.plan?.state
          if (!state || !["cleanup-blocked", "cancelled"].includes(state)) return
          const verificationDue = facts.verificationRetryAt
          if (verificationDue !== undefined && verificationDue > this.now())
            this.wakeScheduler?.(Math.max(0, verificationDue - this.now()))
          if (verificationDue === undefined || verificationDue > this.now()) {
            if (!this.worktreeCleanup.pendingOwnedWorktreeCleanup(facts)) return
            if (!(await this.worktreeCleanup.worktreeCleanupFactsChanged(facts))) return
          }
          const plan = this.store.plan(planID)
          if (!plan || !["cleanup-blocked", "cancelled"].includes(plan.state)) return
          await this.worktreeCleanup.cleanupWorktrees(
            plan,
            fence,
            plan.state === "cancelled" ? "cancellation" : "integration",
            facts,
          )
          const next = this.worktreeCleanup.cleanupFacts(planID).verificationRetryAt
          if (next !== undefined) this.wakeScheduler?.(Math.max(0, next - this.now()))
        })
        if (heartbeatFailed) throw heartbeatError
      }
      const checkoutCleanupDelay = await sectionAsync("tick:retireFinishedCheckout", () =>
        this.worktreeCleanup.retireFinishedCheckout(fence),
      )
      if (checkoutCleanupDelay !== undefined) this.wakeScheduler?.(checkoutCleanupDelay)
      const retirementDelay = await retireNextWorkerSession(this, fence, this.now())
      if (retirementDelay !== undefined) this.wakeScheduler?.(retirementDelay)
      // Stale failed or held work is handed to an Architect as one bundle, then delivered below.
      await sectionAsync("tick:recoveryBundle", async () => {
        // Each step stands alone: one that fails is recorded and the rest still run.
        const step = async (run: () => unknown) => {
          try {
            await run()
          } catch (error) {
            if (errorText(error).includes("Stale scheduler fence")) throw error
            const anchorID = this.store.anchorPlanID()
            if (anchorID)
              this.store.fenced(this.owner, fence, () =>
                this.store.recordOnce(anchorID, null, "RECOVERY_BUNDLE_FAILED", {
                  error: errorText(error).slice(0, 300),
                }),
              )
          }
        }
        // What workers have seen comes first: the rules read it. The account is asked for last,
        // and the notice does not wait for it.
        await step(() => this.workerAccounts.observe())
        await step(() => this.recoveryDetector.evaluate(this.owner, fence))
        const concerns = this.store.read((db) =>
          openConcerns(db, this.directory, { healthChecks: true }),
        )
        await step(() => this.recoveryBundles.raiseHealthChecks(fence, concerns))
        await step(() => this.recoveryBundles.reconcile(fence))
        await step(() => this.workerAccounts.request(concerns))
      })
      // Notices held for a retryable reason are tried again soon, not at the next full interval.
      if (await sectionAsync("tick:deliver", () => this.outcomeDelivery.deliver(fence)))
        this.wakeScheduler?.(15_000)
    } finally {
      await heartbeat?.dispose()
      this.running = false
      for (const resolve of this.idleWaiters.splice(0)) resolve()
    }
  }
  async stop() {
    this.stopped = true
    await this.publication?.stop()
    await this.stackWatch?.stop()
    await this.prDelivery?.stop()
    for (const controller of this.retainedVerificationAborts.values()) controller.abort()
    const activities = new Map<string, VerificationActivity>()
    const abortOwnedActivities = async () => {
      for (const activity of await abortVerificationActivities(
        (candidate) => candidate.owner === this.owner,
      )) {
        activities.set(activity.key, activity)
        if (activity.metadata.kind === "retained")
          await this.checkActivities.settleCancelledRetainedActivity(activity)
      }
    }
    await abortOwnedActivities()
    // An admitted Start or submission still reads and writes the store after its awaits: it
    // settles here, before the caller may close the store, never against a closed one.
    await this.operations.drain()
    if (this.running) await new Promise<void>((resolve) => this.idleWaiters.push(resolve))
    // A tick already inside reconciliation can admit a check after the first
    // sweep. Drain that tick, then abort its exact owned activities before the
    // caller is allowed to close the store.
    await abortOwnedActivities()
    const uncertain = [...activities.values()].find((activity) => checkSettlementProblem(activity))
    if (uncertain)
      throw new Error(
        `Verification activity ${uncertain.key} did not settle conclusively: ${checkSettlementProblem(uncertain)}`,
      )
    this.worktreeCleanup.dispose()
  }

  backgroundBlockReason(session: HostSession): string | undefined {
    return this.workerObservation.backgroundBlockReason(session)
  }

  /**
   * An attempt row counts as an active dispatch reservation until it is settled, so one that no
   * longer has a worker would hold its checkout and write scope forever. Two machine-decided
   * exits, neither depending on Architect contact:
   * - the task's node is already accepted (a retained acceptance recorded before it also settled
   *   the attempt): the attempt becomes `accepted`;
   * - the plan is blocked or ended (a cancelling plan is settled by `cancelWorkers`) and the worker session is gone, or archived and
   *   quiet: the attempt becomes `failed` (blocked plan, so retry/resume stay available) or
   *   `cancelled`.
   * A live session, or an intended or uncertain effect of the attempt, is never settled.
   */
}
