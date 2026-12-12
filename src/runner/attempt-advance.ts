import type { VerificationCandidate } from "./verification-candidate.ts"
import { taskPhaseAction } from "./lifecycle-machines.ts"
import { attemptPhase, taskPhase } from "./task-phase.ts"
import { artifactDrift, artifactUnchanged } from "./artifacts.ts"
import { readCommitHandoff } from "./commit-handoff-store.ts"
import {
  rejectCheckingSubmission,
  alreadyReminded,
  missingResultReason,
  remindMissingResult,
  checkingInput,
  completionRow,
  observeCompletion,
  stagedCompletion,
  outstandingResult,
} from "./task-completion.ts"
import type { DelegatedAgentCapacity } from "./delegated-agent-capacity.ts"
import { nativeSessionHasActivity, workerHasBackgroundWork } from "./host.ts"
import type { WorkerObservationFence } from "./runtime-helpers.ts"
import { runnerAdmissionIn } from "./capacity/admissions.ts"
import { isTakeoverAttempt } from "../recovery/detector.ts"
import { pendingTaskCancel } from "./task-cancel.ts"
import type { HostSession } from "./host.ts"
import { attemptIs } from "./identity-read.ts"
import { errorText } from "./runtime-helpers.ts"
import type { PlanRow, AttemptRow } from "./store.ts"
import type { TerminalWorkerHold } from "./interrupted-continuation.ts"

import type { RuntimeCore } from "./runtime-core.ts"
import type { RuntimeJournal } from "./runtime-journal.ts"
import type { VerificationReview } from "./verification-review.ts"
import type { WorkerObservation } from "./worker-observation.ts"
import type { AttemptSettlementObservation } from "./attempt-settlement-observation.ts"
import { hasOpenTakeoverForAttempt } from "./attempt-takeover-settlement.ts"
import type { Dispatch } from "./dispatch.ts"
import type { ArchitectOwnership } from "./architect-ownership.ts"
import type { TaskRuntime } from "./runtime.ts"
import { terminalWorkerHoldForContinuation } from "./terminal-worker-hold.ts"

/** What the attempt advance reads from the coordinator and its sibling modules; calls are lazy arrows. */
export type AttemptAdvanceDeps = {
  autoResumeInterrupted: boolean
  capacity: DelegatedAgentCapacity
  releaseWorkerSlot: (attemptID: string, sessionID: string) => Promise<boolean>
  workerNoProgressWindowMs: number
  command: TaskRuntime["command"]
  prepareWorker: (plan: PlanRow, attempt: AttemptRow, fence: number) => Promise<void>
  publishSettledSubmission: VerificationCandidate["publishSettledSubmission"]
  verify: VerificationReview["verify"]
  failAttempt: VerificationReview["failAttempt"]
  validArchitect: ArchitectOwnership["validArchitect"]
  observeUsage: Dispatch["observeUsage"]
  journal: {
    hold: RuntimeJournal["hold"]
    terminalWorkerObservation: RuntimeJournal["terminalWorkerObservation"]
  }
  workerObservation: {
    workerEvent: WorkerObservation["workerEvent"]
    matchesWorkerInput: WorkerObservation["matchesWorkerInput"]
    isPriorContinuationInput: WorkerObservation["isPriorContinuationInput"]
    backgroundBlockReason: WorkerObservation["backgroundBlockReason"]
    holdApprovalObservation: WorkerObservation["holdApprovalObservation"]
    workerObservationFence: WorkerObservation["workerObservationFence"]
    workerObservationCurrent: WorkerObservation["workerObservationCurrent"]
    approvalWaitReason: WorkerObservation["approvalWaitReason"]
    resumeTransientObservationWait: WorkerObservation["resumeTransientObservationWait"]
    backgroundWait: WorkerObservation["backgroundWait"]
    attemptSettlementObservation: WorkerObservation["attemptSettlementObservation"]
  }
}

/** What the pass over one running attempt carries from step to step. */
type AdvanceContext = {
  plan: PlanRow
  attempt: AttemptRow
  fence: number
  observation: WorkerObservationFence
  session: HostSession
}

/**
 * Advancing a running attempt: stale-attempt probes, missing and stalled workers, the wait and
 * idle holds, the finished turn, and automatic resume. Owns the per-worker progress and probe
 * state. Moved out of `TaskRuntime` without rewriting; the private aliases below keep the
 * member bodies identical to what they were.
 */
export class AttemptAdvance {
  private readonly capacity: DelegatedAgentCapacity
  private readonly releaseWorkerSlot: AttemptAdvanceDeps["releaseWorkerSlot"]
  private readonly workerNoProgressWindowMs: number
  private readonly autoResumeInterrupted: boolean
  private readonly command: AttemptAdvanceDeps["command"]
  private readonly prepareWorker: AttemptAdvanceDeps["prepareWorker"]
  private readonly publishSettledSubmission: AttemptAdvanceDeps["publishSettledSubmission"]
  private readonly verify: AttemptAdvanceDeps["verify"]
  private readonly failAttempt: AttemptAdvanceDeps["failAttempt"]
  private readonly validArchitect: ArchitectOwnership["validArchitect"]
  private readonly observeUsage: Dispatch["observeUsage"]
  private readonly hold: RuntimeJournal["hold"]
  private readonly terminalWorkerObservation: RuntimeJournal["terminalWorkerObservation"]
  private readonly workerEvent: WorkerObservation["workerEvent"]
  private readonly matchesWorkerInput: WorkerObservation["matchesWorkerInput"]
  private readonly isPriorContinuationInput: WorkerObservation["isPriorContinuationInput"]
  private readonly backgroundBlockReason: WorkerObservation["backgroundBlockReason"]
  private readonly holdApprovalObservation: WorkerObservation["holdApprovalObservation"]
  private readonly workerObservationFence: WorkerObservation["workerObservationFence"]
  private readonly workerObservationCurrent: WorkerObservation["workerObservationCurrent"]
  private readonly approvalWaitReason: WorkerObservation["approvalWaitReason"]
  private readonly resumeTransientObservationWait: WorkerObservation["resumeTransientObservationWait"]
  private readonly backgroundWait: WorkerObservation["backgroundWait"]
  private readonly attemptSettlementObservation: WorkerObservation["attemptSettlementObservation"]

  constructor(
    private readonly core: RuntimeCore,
    deps: AttemptAdvanceDeps,
  ) {
    this.capacity = deps.capacity
    this.releaseWorkerSlot = deps.releaseWorkerSlot
    this.workerNoProgressWindowMs = deps.workerNoProgressWindowMs
    this.autoResumeInterrupted = deps.autoResumeInterrupted
    this.command = (...args) => deps.command(...args)
    this.prepareWorker = (...args) => deps.prepareWorker(...args)
    this.publishSettledSubmission = deps.publishSettledSubmission
    this.verify = (...args) => deps.verify(...args)
    this.failAttempt = (...args) => deps.failAttempt(...args)
    this.validArchitect = (session): session is HostSession => deps.validArchitect(session)
    this.observeUsage = (...args) => deps.observeUsage(...args)
    this.hold = (...args) => deps.journal.hold(...args)
    this.terminalWorkerObservation = (...args) => deps.journal.terminalWorkerObservation(...args)
    this.workerEvent = (...args) => deps.workerObservation.workerEvent(...args)
    this.matchesWorkerInput = (...args) => deps.workerObservation.matchesWorkerInput(...args)
    this.isPriorContinuationInput = (...args) =>
      deps.workerObservation.isPriorContinuationInput(...args)
    this.backgroundBlockReason = (...args) => deps.workerObservation.backgroundBlockReason(...args)
    this.holdApprovalObservation = (...args) =>
      deps.workerObservation.holdApprovalObservation(...args)
    this.workerObservationFence = (...args) =>
      deps.workerObservation.workerObservationFence(...args)
    this.workerObservationCurrent = (...args) =>
      deps.workerObservation.workerObservationCurrent(...args)
    this.approvalWaitReason = (...args) => deps.workerObservation.approvalWaitReason(...args)
    this.resumeTransientObservationWait = (...args) =>
      deps.workerObservation.resumeTransientObservationWait(...args)
    this.backgroundWait = (...args) => deps.workerObservation.backgroundWait(...args)
    this.attemptSettlementObservation = (...args) =>
      deps.workerObservation.attemptSettlementObservation(...args)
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

  private get now() {
    return this.core.now
  }

  private static readonly staleAttemptWindowMs = 60_000
  private readonly staleAttemptProbes = new Map<string, { since: number; probed: number }>()
  async settleStaleAttempts(fence: number) {
    const active = this.store.activeProjectAttempts()
    // A probe entry lives while its attempt is active; a settled attempt frees it.
    const liveIDs = new Set(active.map((attempt) => attempt.id))
    for (const id of this.staleAttemptProbes.keys())
      if (!liveIDs.has(id)) this.staleAttemptProbes.delete(id)
    for (const attempt of active) {
      const plan = this.store.planStatus(attempt.plan_id)
      if (!plan) continue
      if (this.store.latestAttemptID(plan.id, attempt.task_id) !== attempt.id) continue
      // The Architect is finishing this task itself. Its attempt has no native session, so absence
      // says nothing about it: only accept, a plan cancellation, or the abandonment hold ends it.
      if (isTakeoverAttempt(attempt.policy)) continue
      if (
        this.store.read((db) =>
          hasOpenTakeoverForAttempt(db, this.core.directory, plan.id, attempt.id),
        )
      )
        continue
      // A terminal node may have released this attempt already. A different live
      // operation owns its own recovery, including a retained verification.
      const ownsOrReleased = () =>
        this.store.read((db) => {
          const phase = taskPhase(db, attempt.task_id)
          return phase?.phase === "available" || phase?.operation_id === attempt.id
        })
      if (!ownsOrReleased() || this.store.hasOpenEffect(plan.id, attempt.id)) continue
      const node = this.store.node(plan.id, attempt.task_id)
      let target: "accepted" | "failed" | "cancelled" | undefined
      let cause: string
      let workerObservation: AttemptSettlementObservation | undefined
      let observationFence: WorkerObservationFence | undefined
      if (node && ["accepted", "incorporated"].includes(node.state)) {
        if (!["running", "verifying"].includes(attempt.state)) continue
        target = "accepted"
        cause = "node-already-accepted"
      } else if (
        ["running", "verifying"].includes(attempt.state) &&
        ["blocked", "cancelled", "failed", "exhausted"].includes(plan.state)
      ) {
        if (
          plan.state === "blocked" &&
          JSON.parse(attempt.policy).completionTool &&
          attemptPhase(this.store, attempt)
        )
          continue
        // Give the ordinary worker observation time to settle the attempt first, then probe the
        // host at most once per window so a held plan costs no extra read on every tick.
        const now = this.now()
        const seen = this.staleAttemptProbes.get(attempt.id)
        if (seen === undefined) this.staleAttemptProbes.set(attempt.id, { since: now, probed: now })
        if (seen === undefined || now - seen.probed < AttemptAdvance.staleAttemptWindowMs) continue
        seen.probed = now
        const session = attempt.session_id ? await this.host.session(attempt.session_id) : null
        if (!session) {
          target = plan.state === "blocked" ? "failed" : "cancelled"
          cause = "session-absent"
        } else if (session.archived) {
          if (
            session.busy ||
            session.pendingInput ||
            (session.pendingPermissions ?? 0) > 0 ||
            (session.pendingForms ?? 0) > 0 ||
            session.observationUnstable ||
            workerHasBackgroundWork(session)
          )
            continue
          target = plan.state === "blocked" ? "failed" : "cancelled"
          cause = "session-archived-and-quiet"
        } else if (
          plan.state === "blocked" &&
          attempt.state === "running" &&
          session.outcome === undefined &&
          !session.busy &&
          session.pendingInput === false &&
          session.pendingPermissions === 0 &&
          session.pendingForms === 0 &&
          !session.observationUnstable &&
          !workerHasBackgroundWork(session)
        ) {
          if (!attempt.session_id) continue
          const currentPlan = this.store.plan(plan.id)
          if (!currentPlan || currentPlan.version !== plan.version) continue
          const scopeWait = this.store.latestTransition<{
            attemptID?: string
            reason?: string
          }>(plan.id, attempt.task_id, "SCOPE_DECISION_REQUIRED")
          if (scopeWait?.attemptID === attempt.id && scopeWait.reason === currentPlan.reason)
            continue
          observationFence = this.workerObservationFence(currentPlan, attempt)
          if (!observationFence) continue
          const detailed = await this.host.session(attempt.session_id, { messages: true })
          if (!detailed || !this.workerObservationCurrent(observationFence)) continue
          workerObservation = this.attemptSettlementObservation(attempt, detailed)
          if (!workerObservation) continue
          this.observeUsage(attempt, detailed, fence)
          if (!this.workerObservationCurrent(observationFence)) continue
          target = "failed"
          cause = "session-live-idle-exact-completed-input"
        } else continue
      } else continue
      this.store.fenced(this.owner, fence, (db) => {
        if (
          !ownsOrReleased() ||
          hasOpenTakeoverForAttempt(db, this.core.directory, plan.id, attempt.id)
        )
          return
        if (this.store.planStatus(plan.id)?.version !== plan.version) return
        if (observationFence) {
          const currentPlan = this.store.plan(plan.id)
          const scopeWait = this.store.latestTransition<{
            attemptID?: string
            reason?: string
          }>(plan.id, attempt.task_id, "SCOPE_DECISION_REQUIRED")
          if (
            !this.workerObservationCurrent(observationFence) ||
            (scopeWait?.attemptID === attempt.id && scopeWait.reason === currentPlan?.reason)
          )
            return
        }
        const changed = db
          .query(
            `UPDATE runner_attempts SET state=lz_runner_transition('attempt',state,?),artifact=COALESCE(artifact,?)
             WHERE id=? AND state=?`,
          )
          .run(target!, node?.artifact ?? null, attempt.id, attempt.state).changes
        if (changed !== 1) return
        this.staleAttemptProbes.delete(attempt.id)
        this.store.record(plan.id, attempt.task_id, "ATTEMPT_STALE_SETTLED", {
          attemptID: attempt.id,
          sessionID: attempt.session_id,
          workspace: attempt.workspace,
          from: attempt.state,
          to: target,
          planState: plan.state,
          nodeState: node?.state ?? null,
          cause,
          ...(workerObservation ? { workerObservation } : {}),
        })
      })
    }
  }

  private failMissingWorker(
    plan: PlanRow,
    attempt: AttemptRow,
    fence: number,
    observation?: WorkerObservationFence,
  ) {
    this.store.fenced(this.owner, fence, () => {
      if (observation && !this.workerObservationCurrent(observation)) return
      const currentPlan = this.store.plan(plan.id)
      const latest = this.store
        .attempts(plan.id)
        .filter((item) => item.task_id === attempt.task_id)
        .at(-1)
      const node = this.store.nodes(plan.id).find((item) => item.task_id === attempt.task_id)
      if (
        !currentPlan ||
        !["running", "blocked"].includes(currentPlan.state) ||
        latest?.id !== attempt.id ||
        latest.message_id !== attempt.message_id ||
        latest.state !== attempt.state ||
        node?.state !== attempt.state ||
        this.store
          .effects(plan.id)
          .some(
            (effect) =>
              effect.attempt_id === attempt.id && ["intended", "uncertain"].includes(effect.state),
          )
      )
        return
      this.failAttempt(currentPlan, latest, "Owned worker session definitively missing")
      this.store.record(plan.id, attempt.task_id, "WORKER_SESSION_ABSENT", {
        attemptID: attempt.id,
        sessionID: attempt.session_id,
        workspace: attempt.workspace,
        observedAt: this.now(),
        action: "fail",
        retainedWorkPreserved: true,
      })
    })
  }

  /**
   * When the worker last showed progress, from durable facts only: the attempt start, the
   * session's last request start or completion, and the attempt's newest progress row (step,
   * tool and message events, including in-place updates) and the last growth of a running
   * shell's output file. A running shell or child session is not progress by itself: a hung
   * command keeps a shell running forever, silent.
   */
  private lastWorkerProgressAt(attempt: AttemptRow, session: HostSession) {
    const admission = this.store.read((db) => runnerAdmissionIn(db, attempt.id))
    // A turn held for a delegated-agent slot has not started; its window opens at admission.
    if (admission?.state === "queued") return this.now()
    const row = this.store.read((db) =>
      db
        .query<{ at: number | null }, [string, string]>(
          `SELECT max(at,coalesce(latest_observed_at,at)) AS at FROM runner_progress
            WHERE project_directory=? AND ${attemptIs(db)} ORDER BY seq DESC LIMIT 1`,
        )
        .get(this.core.directory, attempt.id),
    )
    return Math.max(
      attempt.started_at,
      session.activityAt ?? 0,
      session.shellOutputAt ?? 0,
      row?.at ?? 0,
      admission?.updated_at ?? 0,
    )
  }

  /**
   * A busy turn with no progress for the whole window is stuck: interrupt it once so the
   * ordinary interrupted-worker path (auto-resume, hold) takes over. A turn still busy and
   * still without progress one window after that interrupt did not stop: hold the plan.
   */
  private async interruptStalledWorker(
    plan: PlanRow,
    attempt: AttemptRow,
    session: HostSession,
    fence: number,
  ) {
    if (this.workerNoProgressWindowMs <= 0) return
    const now = this.now()
    const progressAt = this.lastWorkerProgressAt(attempt, session)
    if (now - progressAt < this.workerNoProgressWindowMs) return
    const prior = this.store.latestTransition<{
      attemptID?: string
      progressAt?: number
      interruptedAt?: number
    }>(plan.id, attempt.task_id, "WORKER_NO_PROGRESS_INTERRUPT")
    if (prior?.attemptID === attempt.id && prior.progressAt === progressAt) {
      if (
        plan.state === "running" &&
        typeof prior.interruptedAt === "number" &&
        now - prior.interruptedAt >= this.workerNoProgressWindowMs
      )
        this.hold(
          plan,
          `Worker made no progress for ${Math.round((now - progressAt) / 60_000)} minute(s) and did not stop when interrupted`,
        )
      return
    }
    const payload = {
      attemptID: attempt.id,
      sessionID: session.id,
      progressAt,
      interruptedAt: now,
      runningShells: session.runningShells ?? 0,
      activeChildren: session.activeChildren ?? 0,
      windowMs: this.workerNoProgressWindowMs,
    }
    await this.host.interrupt(session.id)
    this.store.fenced(this.owner, fence, () =>
      this.store.record(plan.id, attempt.task_id, "WORKER_NO_PROGRESS_INTERRUPT", payload),
    )
  }

  /**
   * An idle worker (not running, no shell, no child, no approval) whose inbox still holds input
   * after a whole no-progress window will not run it: the host queued it for a session it does not
   * resume (a shell notice queued across a restart). Waiting on it has no exit, so the entries are
   * cancelled through the host and the next pass settles the idle turn the ordinary way.
   */
  private async cancelStrandedInput(ctx: AdvanceContext): Promise<boolean> {
    const { plan, attempt, fence, session } = ctx
    if (
      this.workerNoProgressWindowMs <= 0 ||
      !this.host.cancelStrandedInput ||
      session.busy ||
      !session.pendingInput ||
      session.observationUnstable ||
      workerHasBackgroundWork(session) ||
      (session.pendingPermissions ?? 0) > 0 ||
      (session.pendingForms ?? 0) > 0
    )
      return false
    const progressAt = this.lastWorkerProgressAt(attempt, session)
    if (this.now() - progressAt < this.workerNoProgressWindowMs) return false
    const inboxIDs = await this.host.cancelStrandedInput({
      sessionID: session.id,
      attemptID: attempt.id,
      directory: attempt.workspace,
    })
    this.store.fenced(this.owner, fence, () =>
      this.store.record(plan.id, attempt.task_id, "WORKER_STRANDED_INPUT_CANCELLED", {
        attemptID: attempt.id,
        sessionID: session.id,
        inboxIDs,
        progressAt,
        windowMs: this.workerNoProgressWindowMs,
      }),
    )
    return true
  }

  async advanceAttempt(plan: PlanRow, attempt: AttemptRow, fence: number) {
    const action = taskPhaseAction(attemptPhase(this.store, attempt))
    if (action === "promptWorker") {
      await this.prepareWorker(plan, attempt, fence)
      return
    }
    if (!new Set(["running", "blocked"]).has(plan.state)) return
    const pending =
      JSON.parse(attempt.policy).inlineChecks && this.store.read((db) => checkingInput(db, attempt))
    if (pending && action === "observeWorker") {
      const started = this.store.fencedAtomic(this.owner, fence, (db) => {
        if (attemptPhase(this.store, attempt) !== "implementation" || !checkingInput(db, attempt))
          return
        this.store.move(plan.id, attempt.task_id, "VERIFY")
        db.query(
          "UPDATE runner_attempts SET state=lz_runner_transition('attempt',state,'verifying'),artifact=NULL WHERE id=?",
        ).run(attempt.id)
        return this.store.attempt(attempt.id)
      })
      if (!started) return
      attempt = started
    }
    if (action === "runChecks" || pending) {
      const worker = await this.host.session(
        attempt.session_id,
        pending ? { messages: true } : undefined,
      )
      if (pending) {
        if (worker?.observationUnstable) return
        if (
          !worker ||
          worker.archived ||
          (worker.turn?.inputID && worker.turn.inputID !== pending) ||
          worker.outcome === "interrupted" ||
          worker.outcome === "failed"
        ) {
          rejectCheckingSubmission(
            this.core,
            attempt,
            fence,
            "The submitting native turn stopped or was replaced. Submit from the active assignment.",
            true,
          )
          return
        }
        if (workerHasBackgroundWork(worker) || worker.pendingForms || worker.pendingPermissions) {
          rejectCheckingSubmission(
            this.core,
            attempt,
            fence,
            "Finish pending background work and resolve outstanding permissions or forms before submitting.",
            true,
          )
          return
        }
      } else if (worker && nativeSessionHasActivity(worker)) return
      await this.verify(plan, attempt, this.store.repository.get(attempt.task_id)!.proposal, fence)
      return
    }
    if (action !== "observeWorker") return
    const observation = this.workerObservationFence(plan, attempt)
    if (!observation) return
    const session = await this.observeAdvancedSession(plan, attempt, fence, observation)
    if (!session) return
    const ctx: AdvanceContext = { plan, attempt, fence, observation, session }
    if (await this.holdWorkerWaits(ctx)) return
    if (await this.cancelStrandedInput(ctx)) return
    if (await this.settleIdleWorker(ctx)) return
    await this.finishWorkerTurn(ctx)
  }

  /** The worker's session as the runtime now sees it, or undefined when the pass should stop. */
  private async observeAdvancedSession(
    plan: PlanRow,
    attempt: AttemptRow,
    fence: number,
    observation: WorkerObservationFence,
  ): Promise<HostSession | undefined> {
    let session = await this.host.session(attempt.session_id)
    if (session) this.observeUsage(attempt, session, fence)
    if (!this.workerObservationCurrent(observation)) return undefined
    if (!session) {
      this.failMissingWorker(plan, attempt, fence, observation)
      return undefined
    }
    if (
      plan.state === "blocked" &&
      this.approvalWaitReason(plan.reason) &&
      session.pendingPermissions === 0 &&
      session.pendingForms === 0 &&
      session.pendingInput === false &&
      !session.observationUnstable &&
      session.outcome === undefined
    ) {
      const detailed = await this.host.session(attempt.session_id, { messages: true })
      if (detailed) this.observeUsage(attempt, detailed, fence)
      if (!this.workerObservationCurrent(observation)) return undefined
      if (!detailed) return undefined
      session = detailed
    }
    return session
  }

  /** The turn belongs to an earlier continuation input, not the one this attempt is waiting on. */
  private staleContinuationTurn(attempt: AttemptRow, session: HostSession) {
    return Boolean(
      session.turn &&
      !this.matchesWorkerInput(attempt, session.turn.inputID) &&
      this.isPriorContinuationInput(attempt, session.turn.inputID),
    )
  }

  /** The plan is already held on this exact terminal worker observation. */
  private terminalHoldUnchanged(plan: PlanRow, attempt: AttemptRow, session: HostSession) {
    const previousHold = this.store.latestTransition<{ workerObservation?: TerminalWorkerHold }>(
      plan.id,
      null,
      "BLOCKED",
    )?.workerObservation
    const unchanged =
      (session.outcome === "failed" || session.outcome === "succeeded") &&
      (session.outcome === "succeeded" ||
        (typeof session.idleAt === "number" && Number.isFinite(session.idleAt))) &&
      previousHold?.kind === "terminal-worker-observation" &&
      previousHold.attemptID === attempt.id &&
      previousHold.sessionID === session.id &&
      previousHold.workspace === attempt.workspace &&
      previousHold.outcome === session.outcome &&
      previousHold.idleAt === session.idleAt &&
      (!session.turn ||
        (previousHold.inputID === session.turn.inputID &&
          previousHold.turnState === session.turn.state))
    return { previousHold, unchanged }
  }

  /** Holds the plan while the worker waits on approvals, input or background work. True when held. */
  private async holdWorkerWaits(ctx: AdvanceContext): Promise<boolean> {
    const { plan, attempt, fence, observation, session } = ctx
    const approvalWait = (session.pendingPermissions ?? 0) > 0 || (session.pendingForms ?? 0) > 0
    if (
      !session.observationUnstable &&
      !this.backgroundBlockReason(session) &&
      (approvalWait || (!session.busy && !session.pendingInput && session.outcome !== undefined))
    )
      await this.releaseWorkerSlot(attempt.id, session.id)
    if (approvalWait) {
      this.holdApprovalObservation(plan, attempt, session, observation, fence)
      return true
    }
    if (
      plan.state === "blocked" &&
      this.approvalWaitReason(plan.reason) &&
      session.outcome === undefined
    ) {
      this.resumeTransientObservationWait(plan, attempt, session, observation, fence, true)
      return true
    }
    if (this.staleContinuationTurn(attempt, session)) return true
    if (session.busy) await this.interruptStalledWorker(plan, attempt, session, fence)
    const backgroundReason = this.backgroundBlockReason(session)
    const { previousHold, unchanged } = this.terminalHoldUnchanged(plan, attempt, session)
    if (
      !session.busy &&
      !session.pendingInput &&
      !session.observationUnstable &&
      backgroundReason &&
      session.outcome !== "interrupted" &&
      ((session.outcome !== "failed" && session.outcome !== "succeeded") ||
        unchanged ||
        session.archived ||
        session.outcome === "succeeded")
    ) {
      this.hold(
        plan,
        backgroundReason,
        ["audit", "reconcile", "cancel"],
        unchanged ? previousHold : undefined,
        observation,
        { kind: "worker-background", attemptID: attempt.id },
      )
      this.backgroundWait(plan, attempt, session, backgroundReason, fence)
      return true
    }
    return false
  }

  /**
   * An idle worker with an outcome is read again with its messages before the outcome is trusted.
   * True when the pass is settled (held, failed or still unstable); false to go on to the outcome.
   */
  private async settleIdleWorker(ctx: AdvanceContext): Promise<boolean> {
    const { plan, attempt, fence, observation } = ctx
    if (
      !ctx.session.busy &&
      !ctx.session.pendingInput &&
      !ctx.session.observationUnstable &&
      ctx.session.outcome
    ) {
      const detailed = await this.host.session(attempt.session_id, { messages: true })
      if (detailed) this.observeUsage(attempt, detailed, fence)
      if (!this.workerObservationCurrent(observation)) return true
      if (!detailed) {
        this.failMissingWorker(plan, attempt, fence, observation)
        return true
      }
      ctx.session = detailed
      const session = detailed
      if ((session.pendingPermissions ?? 0) > 0 || (session.pendingForms ?? 0) > 0) {
        this.holdApprovalObservation(plan, attempt, session, observation, fence)
        return true
      }
      if (session.busy || session.pendingInput || session.observationUnstable) return true
      if (this.staleContinuationTurn(attempt, session)) return true
      const detailedBackgroundReason = this.backgroundBlockReason(session)
      if (session.outcome === "interrupted") {
        await this.holdInterruptedWorker(ctx, detailedBackgroundReason)
        return true
      }
      if (detailedBackgroundReason) {
        this.holdDetailedBackground(ctx, detailedBackgroundReason)
        return true
      }
    }
    const { session } = ctx
    return Boolean(
      session.busy || session.pendingInput || session.observationUnstable || !session.outcome,
    )
  }

  private async holdInterruptedWorker(ctx: AdvanceContext, backgroundReason: string | undefined) {
    const { plan, attempt, fence, observation, session } = ctx
    this.workerEvent(plan, attempt, "WORKER_STOPPED", fence, "interrupted", session.turn?.inputID)
    const reason = backgroundReason
      ? `Worker execution was interrupted; ${backgroundReason}`
      : this.interruptedHoldReason(plan.id, attempt)
    if (backgroundReason) this.backgroundWait(plan, attempt, session, backgroundReason, fence)
    this.hold(
      plan,
      reason,
      ["audit", "reconcile", "cancel"],
      this.terminalWorkerObservation(attempt, session),
      observation,
      backgroundReason ? { kind: "worker-background", attemptID: attempt.id } : undefined,
    )
    if (!backgroundReason)
      await this.autoResumeInterruptedWorker(plan.id, attempt.id, session, observation, fence)
  }

  /** A worker that ended (or is idle) while background work it started is still running. */
  private holdDetailedBackground(ctx: AdvanceContext, backgroundReason: string) {
    const { plan, attempt, fence, observation, session } = ctx
    if (session.outcome === "failed" || session.outcome === "succeeded") {
      this.workerEvent(
        plan,
        attempt,
        "WORKER_STOPPED",
        fence,
        session.outcome,
        session.turn?.inputID,
      )
      this.backgroundWait(plan, attempt, session, backgroundReason, fence)
      this.hold(
        plan,
        `Worker execution ${session.outcome === "failed" ? "failed" : "completed"}; ${backgroundReason}`,
        ["audit", "reconcile", "cancel"],
        this.terminalWorkerObservation(attempt, session),
        observation,
        { kind: "worker-background", attemptID: attempt.id },
      )
      return
    }
    this.hold(plan, backgroundReason, ["audit", "reconcile", "cancel"], undefined, observation, {
      kind: "worker-background",
      attemptID: attempt.id,
    })
    this.backgroundWait(plan, attempt, session, backgroundReason, fence)
  }

  /** The worker is idle with an outcome: fail, hold, or move the attempt on to verification. */
  private async finishWorkerTurn(ctx: AdvanceContext) {
    const { attempt, fence, session } = ctx
    if (this.resumeTransientObservationWait(ctx.plan, attempt, session, ctx.observation, fence)) {
      ctx.plan = this.store.plan(ctx.plan.id)!
      ctx.observation = this.workerObservationFence(ctx.plan, attempt) ?? ctx.observation
    }
    const { plan, observation } = ctx
    if (
      session.outcome === "succeeded" &&
      (!session.turn ||
        (!this.matchesWorkerInput(attempt, session.turn.inputID) &&
          !(
            JSON.parse(attempt.policy).completionTool &&
            session.turn.restartInputs?.includes(attempt.message_id)
          )) ||
        session.turn.state !== "completed")
    ) {
      this.settleUnconfirmedSuccess(plan, attempt, session, observation)
      return
    }
    this.workerEvent(plan, attempt, "WORKER_STOPPED", fence, session.outcome, session.turn?.inputID)
    if (session.outcome !== "succeeded") {
      if (session.outcome === "interrupted") {
        this.hold(
          plan,
          this.interruptedHoldReason(plan.id, attempt),
          ["audit", "reconcile", "resume", "cancel"],
          this.terminalWorkerObservation(attempt, session),
          observation,
        )
        await this.autoResumeInterruptedWorker(plan.id, attempt.id, session, observation, fence)
        return
      }
      const providerFailure = session.outcome === "failed" ? session.providerFailure : undefined
      if (
        providerFailure &&
        session.turn?.inputID &&
        !this.matchesWorkerInput(attempt, session.turn.inputID)
      ) {
        this.hold(
          plan,
          "Native provider failure belongs to an input outside the current assigned attempt. The assigned input's outcome is uncertain.",
          ["audit", "reconcile", "cancel"],
          undefined,
          observation,
        )
        return
      }
      const failureReason = providerFailure
        ? `Worker failed: ${providerFailure.type}: ${providerFailure.message}`
        : `Worker ${session.outcome}`
      this.failAttempt(
        plan,
        attempt,
        failureReason,
        session.outcome === "failed" ? this.terminalWorkerObservation(attempt, session) : undefined,
      )
      return
    }
    const task = this.store.repository.get(attempt.task_id)!
    if (attempt.state === "running") {
      const input = session.turn!.inputID!
      const policy = JSON.parse(attempt.policy)
      const commitHandoff = policy.commitHandoff === true
      const staged = stagedCompletion(attempt)
      const routed = this.store.read((db) =>
        outstandingResult(db, attempt, input, staged ? session.turn?.restartInputs : undefined),
      )
      const completion = routed?.row
      const passed =
        policy.inlineChecks &&
        completion?.state === "submitted" &&
        (!staged || completion.route_state === "passed")
      const changed =
        passed &&
        !commitHandoff &&
        (!attempt.artifact || !(await artifactUnchanged(attempt.workspace, attempt.artifact)))
      const handoff =
        passed && commitHandoff && attempt.artifact
          ? this.store.read((db) =>
              readCommitHandoff(db, {
                attemptID: attempt.id,
                assignmentID: attempt.message_id,
                inputID: routed?.input ?? input,
              }),
            )
          : undefined
      let drift: Awaited<ReturnType<typeof artifactDrift>> | undefined
      let driftError: string | undefined
      if (handoff && attempt.artifact) {
        try {
          drift = await artifactDrift(
            attempt.workspace,
            attempt.artifact,
            handoff.selectedPaths,
            handoff.sourceHead,
          )
        } catch (error) {
          driftError = errorText(error)
        }
      }
      const advance = this.store.fencedAtomic(this.owner, fence, (db) => {
        if (!this.workerObservationCurrent(observation)) return false
        if (changed)
          db.query(
            "UPDATE runner_task_results SET state=lz_runner_transition('completion',state,'FAIL'),verdict=? WHERE attempt_id=? AND assignment_id=? AND input_id=? AND state='submitted'",
          ).run(
            JSON.stringify("Workspace changed after checks passed"),
            attempt.id,
            attempt.message_id,
            input,
          )
        const tool = JSON.parse(attempt.policy).completionTool
        // Legacy attempts keep their route row without the staged machine: a terminal
        // failed route (the completion cap was reached) fails the attempt here instead
        // of leaving the ended turn to the remind/hold paths. Restart-input filtering
        // stays staged-only, matching the routed read above.
        const pending = outstandingResult(
          db,
          attempt,
          input,
          staged ? session.turn?.restartInputs : [],
        )
        if (pending?.row.route_state === "failed") {
          // failAttempt binds the reason positionally: a verdict of a non-text shape
          // must not wedge settlement into a re-throw loop.
          const parsed = pending.row.verdict ? JSON.parse(pending.row.verdict) : undefined
          const reason =
            typeof parsed === "string" && parsed
              ? parsed
              : "Mechanical checks exhausted the route failure limit"
          this.failAttempt(plan, attempt, reason, this.terminalWorkerObservation(attempt, session))
          return false
        }
        const needsSubmission = staged && (changed || pending?.row.route_state !== "passed")
        if (
          tool &&
          (needsSubmission ||
            observeCompletion(this.store, db, attempt, pending?.input ?? input, {
              type: "SETTLE",
            }) !== "complete")
        ) {
          const stage = staged
            ? changed
              ? "awaiting_work"
              : (pending?.row.route_state ?? "awaiting_work")
            : undefined
          const reason =
            (changed ? "Workspace changed after checks passed. " : "") +
            missingResultReason(tool, stage)
          if (alreadyReminded(this.store, attempt)) {
            this.hold(
              plan,
              reason,
              ["resume", "audit", "cancel"],
              this.terminalWorkerObservation(attempt, session),
              observation,
            )
            return false
          }
          remindMissingResult(
            this.store,
            this.capacity,
            attempt,
            reason,
            changed ? undefined : pending?.input,
          )
          return false
        }
        if (observation.nodeState !== "verifying") this.store.move(plan.id, task.id, "VERIFY")
        db.query(
          "UPDATE runner_attempts SET state=lz_runner_transition('attempt',state,'verifying') WHERE id=?",
        ).run(attempt.id)
        if (policy.inlineChecks) {
          const verdict = completionRow(db, attempt, pending?.input ?? input)?.verdict
          if (!verdict) throw new Error("The settled result has no check verdict")
          const source = {
            attemptID: attempt.id,
            workspace: attempt.workspace,
            approvedArtifact: attempt.artifact,
          }
          if (driftError)
            this.store.recordOnce(plan.id, attempt.task_id, "COMMITTED_WORKSPACE_DRIFT_UNKNOWN", {
              ...source,
              error: driftError,
            })
          else if (drift && (drift.paths.length || drift.headChanged))
            this.store.recordOnce(plan.id, attempt.task_id, "COMMITTED_WORKSPACE_DRIFT", {
              ...source,
              ...drift,
            })
          this.publishSettledSubmission(plan, attempt, JSON.parse(verdict), fence)
          return false
        }
        return true
      })
      if (!advance) return
    }
    await this.verify(plan, attempt, task.proposal, fence)
  }

  /** The worker reported success without a completed response to the assigned input. */
  private settleUnconfirmedSuccess(
    plan: PlanRow,
    attempt: AttemptRow,
    session: HostSession,
    observation: WorkerObservationFence,
  ) {
    if (
      session.turn &&
      this.matchesWorkerInput(attempt, session.turn.inputID) &&
      session.turn.state === "pending"
    )
      return
    // A completed turn for a different input is a follow-up the Architect can bind
    // (reconcile); say so and advertise it.
    if (session.turn && !this.matchesWorkerInput(attempt, session.turn.inputID)) {
      this.hold(
        plan,
        "Native worker success does not match a completed response to the current assigned input",
        ["audit", "reconcile", "retry", "cancel"],
        undefined,
        observation,
      )
      return
    }
    // The worker went idle without a completed response to its assigned input:
    // an observable failure of the attempt, retried through the normal path.
    this.failAttempt(
      plan,
      attempt,
      "Worker went idle without a completed response to the assigned input",
    )
  }

  /**
   * The hold reason of an interrupted worker: the host's refusal of the latest automatic resume
   * of this stop, when there was one, so the Architect and the Tasks panel see the real cause.
   */
  private interruptedHoldReason(planID: string, attempt: AttemptRow) {
    const refused = this.store.latestTransition<{
      attemptID?: string
      stoppedAt?: number
      error?: string
    }>(planID, attempt.task_id, "WORKER_AUTO_RESUME_REFUSED")
    return refused?.attemptID === attempt.id &&
      refused.error &&
      refused.stoppedAt === this.latestStopAt(planID, attempt)
      ? `Worker execution was interrupted; automatic resume was refused: ${refused.error}`
      : "Worker execution was interrupted; the runtime could not resume it"
  }

  private latestStopAt(planID: string, attempt: AttemptRow) {
    const stop = this.store.latestTransition<{ attemptID?: string; observedAt?: number }>(
      planID,
      attempt.task_id,
      "WORKER_STOPPED",
    )
    return stop?.attemptID === attempt.id ? (stop.observedAt ?? null) : null
  }

  /**
   * The interruption marker can race the native completed-turn observation. If the exact assigned
   * input is now conclusively succeeded, clear only that interruption hold; do not send a second
   * prompt and do not turn a real interrupted worker into a false success.
   */
  private async settleInterruptedCompletedTurn(
    planID: string,
    attemptID: string,
    inputID: string | null | undefined,
    fence: number,
  ) {
    if (!inputID) return false
    const attempt = this.store.attempts(planID).find((candidate) => candidate.id === attemptID)
    const plan = this.store.plan(planID)
    if (
      !attempt ||
      !plan ||
      plan.state !== "blocked" ||
      plan.artifact !== null ||
      !plan.reason?.startsWith("Worker execution was interrupted")
    )
      return false
    const node = this.store.node(planID, attempt.task_id)
    const hold = terminalWorkerHoldForContinuation(
      this.store,
      plan,
      node,
      attempt,
      inputID,
      this.matchesWorkerInput,
    )
    if (
      !hold ||
      hold.attemptID !== attempt.id ||
      hold.sessionID !== attempt.session_id ||
      hold.workspace !== attempt.workspace ||
      hold.inputID !== inputID ||
      hold.outcome !== "interrupted"
    )
      return false
    const worker = await this.host.session(attempt.session_id, { messages: true })
    if (
      !worker ||
      worker.id !== attempt.session_id ||
      worker.archived ||
      worker.busy ||
      worker.pendingInput ||
      worker.observationUnstable ||
      worker.outcome !== "succeeded" ||
      worker.turn?.inputID !== inputID ||
      worker.turn.state !== "completed" ||
      (worker.pendingPermissions ?? 0) !== 0 ||
      (worker.pendingForms ?? 0) !== 0 ||
      workerHasBackgroundWork(worker) ||
      !this.matchesWorkerInput(attempt, inputID)
    )
      return false
    const changed = this.store.fenced(this.owner, fence, (db) => {
      const current = db
        .query<{ state: string; reason: string | null; version: number; owner: string }, [string]>(
          "SELECT state,reason,version,owner FROM runner_plans WHERE id=?",
        )
        .get(planID)
      const latest = this.store.currentTaskAttempt(planID, attempt.task_id)
      if (
        !current ||
        current.state !== "blocked" ||
        current.reason !== plan.reason ||
        latest?.id !== attempt.id ||
        latest.state !== attempt.state ||
        latest.session_id !== worker.id ||
        latest.message_id !== attempt.message_id
      )
        return false
      return (
        db
          .query(
            "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'running'),reason=NULL,version=version+1 WHERE id=? AND state='blocked' AND reason=? AND version=? AND owner=?",
          )
          .run(planID, plan.reason, current.version, current.owner).changes === 1
      )
    })
    if (changed)
      this.store.record(planID, attempt.task_id, "WORKER_OBSERVATION_SETTLED", {
        previousReason: plan.reason,
        observation: "interrupted-turn-settled",
        attemptID: attempt.id,
        inputID,
      })
    return changed
  }

  /**
   * An interrupted worker resumes from its live state; nobody has to command it.
   * Bounded per attempt so a worker that keeps being interrupted surfaces in the hold. Each try
   * is recorded as attempted, then as resumed (admitted) or refused with the host's reason.
   */
  private async autoResumeInterruptedWorker(
    planID: string,
    attemptID: string,
    session: HostSession,
    observation: WorkerObservationFence,
    fence: number,
  ) {
    if (!this.autoResumeInterrupted) return
    const plan = this.store.plan(planID)
    const attempt = this.store.attempts(planID).find((candidate) => candidate.id === attemptID)
    if (!plan || plan.state !== "blocked" || !attempt) return
    // An interrupt that a task-scoped cancel caused or raced is never resumed.
    if (pendingTaskCancel(this.store, planID, attempt.task_id)) return
    const prior = this.store.activityCount(planID, attempt.task_id, {
      events: ["WORKER_AUTO_RESUME_ATTEMPTED"],
      payload: { attemptID: attempt.id },
    })
    if (prior >= 3 || !this.validArchitect(await this.host.session(plan.owner))) return
    const tried = { attemptID: attempt.id, messageID: attempt.message_id }
    const inputID = session.turn?.inputID
    if (await this.settleInterruptedCompletedTurn(planID, attempt.id, inputID, fence)) {
      this.store.record(planID, attempt.task_id, "WORKER_AUTO_RESUMED", {
        ...tried,
        status: "already-settled",
      })
      return
    }
    this.store.record(planID, attempt.task_id, "WORKER_AUTO_RESUME_ATTEMPTED", tried)
    let result: unknown
    try {
      result = await this.command(
        {
          requestID: `auto-resume:${attempt.id}:${attempt.message_id}:${prior + 1}`,
          planID,
          action: "resume",
          taskID: attempt.task_id,
          attemptID: attempt.id,
          reason: "The worker was interrupted; the runtime resumes it from its live state",
        },
        plan.owner,
      )
    } catch (error) {
      if (await this.settleInterruptedCompletedTurn(planID, attempt.id, inputID, fence)) {
        this.store.record(planID, attempt.task_id, "WORKER_AUTO_RESUMED", {
          ...tried,
          status: "already-settled",
        })
        return
      }
      // The host or the continuation checks refused: say so, with the reason, on the hold.
      const text = errorText(error) || "Resume was refused without a reason"
      this.store.record(planID, attempt.task_id, "WORKER_AUTO_RESUME_REFUSED", {
        ...tried,
        stoppedAt: this.latestStopAt(planID, attempt),
        error: text,
      })
      const current = this.store.plan(planID)
      if (current?.state === "blocked")
        this.hold(
          current,
          this.interruptedHoldReason(planID, attempt),
          ["audit", "reconcile", "resume", "cancel"],
          this.terminalWorkerObservation(attempt, session),
          observation,
        )
      return
    }
    this.store.record(planID, attempt.task_id, "WORKER_AUTO_RESUMED", {
      ...tried,
      status: (result as { status?: unknown } | null)?.status ?? null,
    })
  }
}
