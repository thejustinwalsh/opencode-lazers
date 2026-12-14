import type { PlanWait } from "./plan-machine.ts"
import { fingerprint } from "../identity.ts"
import { holdActions } from "./hold-actions.ts"
import type { AdoptionExecution } from "./adoption-execution.ts"
import type { OutcomeOwnership } from "./inbox.ts"
import type { TerminalWorkerHold } from "./interrupted-continuation.ts"
import type { HostSession } from "./host.ts"
import { terminalPlanStates as terminal } from "./plan-control.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import {
  errorText,
  isRerunnableEffect,
  messageID,
  type StartupRecoveryAuthorization,
  type WorkerObservationFence,
} from "./runtime-helpers.ts"
import {
  nativeWorktreeFailureEvidence,
  nativeWorktreeFailureFromReceipt,
  UNCERTAIN_EFFECT_RECEIPT_SCHEMA,
  worktreeDiskFull,
  worktreeRetryDelays,
  worktreeRetryOf,
} from "./startup-recovery.ts"
import type { AttemptRow, EffectRow, PlanRow } from "./store.ts"
import { planIs } from "./identity-read.ts"

/** What the journal reads from the coordinator's other regions; each call is a lazy arrow. */
export type JournalDeps = {
  workerObservationCurrent: (observation: WorkerObservationFence) => boolean
  startupRecoveryAuthorization: (
    plan: PlanRow,
    attempt: AttemptRow,
  ) => StartupRecoveryAuthorization | undefined
  startupRecoveryAuthorityCurrent: (
    plan: PlanRow,
    attempt: AttemptRow,
    authorization: StartupRecoveryAuthorization,
  ) => boolean
  holdAdoption: AdoptionExecution["holdAdoption"]
  wakeScheduler?: (delay: number) => void
}

/**
 * The runner's outbox and effect writers: plan holds, outcomes, and the intended, completed,
 * superseded and uncertain effect records. Moved out of `TaskRuntime` without rewriting; the
 * private aliases below keep the member bodies identical to what they were.
 */
export class RuntimeJournal {
  private readonly adoptionExecution: { holdAdoption: JournalDeps["holdAdoption"] }
  private readonly workerObservationCurrent: JournalDeps["workerObservationCurrent"]
  private readonly startupRecoveryAuthorization: JournalDeps["startupRecoveryAuthorization"]
  private readonly startupRecoveryAuthorityCurrent: JournalDeps["startupRecoveryAuthorityCurrent"]

  constructor(
    private readonly core: RuntimeCore,
    private readonly deps: JournalDeps,
  ) {
    this.adoptionExecution = { holdAdoption: (...args) => deps.holdAdoption(...args) }
    this.workerObservationCurrent = (...args) => deps.workerObservationCurrent(...args)
    this.startupRecoveryAuthorization = (...args) => deps.startupRecoveryAuthorization(...args)
    this.startupRecoveryAuthorityCurrent = (...args) =>
      deps.startupRecoveryAuthorityCurrent(...args)
  }

  private get store() {
    return this.core.store
  }

  private get owner() {
    return this.core.owner
  }

  private get projectID() {
    return this.core.projectID
  }

  private get directory() {
    return this.core.directory
  }

  hold(
    plan: PlanRow,
    reason: string,
    requestedActions: readonly string[] = ["audit", "reconcile", "cancel"],
    workerObservation?: TerminalWorkerHold,
    observationFence?: WorkerObservationFence,
    waitFor?: PlanWait,
  ) {
    // A hold advertises every action that unblocks its reason.
    const allowedActions = holdActions(reason, requestedActions)
    const currentObservation = this.store.atomic((db) => {
      if (observationFence && !this.workerObservationCurrent(observationFence)) return false
      const current = db
        .query<{ state: string; reason: string | null; wait_context: string | null }, [string]>(
          "SELECT state,reason,wait_context FROM runner_plans WHERE id=?",
        )
        .get(plan.id)
      if (!current) throw new Error("Plan not found")
      // A late failure cannot reverse an already-authorized cancellation or final integration.
      if (["cancelling", "cancelled", "integrated"].includes(current.state)) return false
      const previousBlocked = db
        .query<{ payload: string }, [string]>(
          `SELECT payload FROM runner_transitions WHERE ${planIs(db, "runner_transitions")} AND task_id IS NULL AND event='BLOCKED' ORDER BY id DESC LIMIT 1`,
        )
        .get(plan.id)
      let previousWait: unknown
      let previousObservation: unknown
      try {
        previousObservation = previousBlocked
          ? (JSON.parse(previousBlocked.payload) as { workerObservation?: unknown })
              .workerObservation
          : undefined
        previousWait = current.wait_context ? JSON.parse(current.wait_context) : undefined
      } catch {
        previousObservation = undefined
      }
      const observationChanged =
        workerObservation !== undefined
          ? JSON.stringify(previousObservation) !== JSON.stringify(workerObservation)
          : previousObservation !== undefined
      const changedReason = current.state !== "blocked" || current.reason !== reason
      if (
        !observationChanged &&
        !changedReason &&
        JSON.stringify(previousWait) === JSON.stringify(waitFor)
      )
        return true
      db.query(
        "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'blocked'),reason=?,version=version+1 WHERE id=?",
      ).run(reason, plan.id)
      if (waitFor)
        db.query("UPDATE runner_plans SET wait_context=? WHERE id=?").run(
          JSON.stringify(waitFor),
          plan.id,
        )
      this.store.record(plan.id, null, "BLOCKED", {
        reason,
        ...(workerObservation ? { workerObservation } : {}),
        ...(waitFor ? { waitFor } : {}),
      })
      this.outcome(plan.id, { status: "blocked", reason, allowedActions }, true)
      return true
    })
    if (!currentObservation) return undefined
    return {
      status: "blocked",
      reason,
      planID: plan.id,
      version: this.store.plan(plan.id)!.version,
    }
  }

  terminalWorkerObservation(
    attempt: AttemptRow,
    worker: HostSession,
  ): TerminalWorkerHold | undefined {
    if (
      worker.outcome !== "interrupted" &&
      worker.outcome !== "failed" &&
      worker.outcome !== "succeeded"
    )
      return undefined
    return {
      kind: "terminal-worker-observation",
      attemptID: attempt.id,
      sessionID: attempt.session_id,
      workspace: attempt.workspace,
      inputID: worker.turn?.inputID,
      outcome: worker.outcome,
      turnState: worker.turn?.state,
      idleAt: worker.idleAt,
      busy: worker.busy,
      pendingInput: worker.pendingInput ?? false,
      pendingPermissions: worker.pendingPermissions ?? 0,
      pendingForms: worker.pendingForms ?? 0,
      observationUnstable: worker.observationUnstable ?? false,
      ...(worker.providerFailure ? { providerFailure: worker.providerFailure } : {}),
    }
  }
  outcome(planID: string, payload: unknown, resume: boolean) {
    const plan = this.store.plan(planID)!
    const full = {
      planID,
      planRevision: plan.revision,
      version: plan.version,
      ...(payload as object),
      currentPlan: { state: plan.state, reason: plan.reason },
      reviewableTasks: this.store
        .nodes(planID)
        .filter((node) => node.state === "accepted" && node.artifact)
        .map((node) => {
          const attempt = this.store
            .attempts(planID)
            .findLast(
              (candidate) =>
                candidate.task_id === node.task_id &&
                candidate.state === "accepted" &&
                candidate.artifact === node.artifact,
            )
          const adoption = this.store
            .adoptions(planID)
            .find(
              (candidate) =>
                candidate.state === "accepted" &&
                candidate.task_id === node.task_id &&
                candidate.descendant_commit === node.artifact,
            )
          return {
            taskID: node.task_id,
            artifact: node.artifact,
            attemptID: attempt?.id ?? null,
            ...(adoption ? { adoptionID: adoption.id } : {}),
            evidence: this.store.repository
              .get(node.task_id)!
              .proposal.verification.map((check) => check.id),
          }
        }),
    }
    const id = fingerprint(full)
    const nativeMessageID = messageID()
    const metadata: OutcomeOwnership = {
      lazersKind: "runner-outcome",
      lazersProjectID: this.projectID,
      lazersProjectDirectory: this.directory,
      lazersPlanID: planID,
      lazersOutboxID: id,
      lazersMessageID: nativeMessageID,
      lazersSessionID: plan.owner,
      lazersStatus:
        typeof payload === "object" &&
        payload !== null &&
        "status" in payload &&
        typeof payload.status === "string"
          ? payload.status
          : "update",
      lazersVersion: plan.version,
    }
    this.store.atomic((db) => {
      db.query(
        "INSERT OR IGNORE INTO runner_outbox(id,plan_id,session_id,message_id,payload,state,resume,metadata,receipt) VALUES(?,?,?,?,?,'pending',?,?,NULL)",
      ).run(
        id,
        planID,
        plan.owner,
        nativeMessageID,
        JSON.stringify(full),
        Number(resume),
        JSON.stringify(metadata),
      )
      this.store.repository.changed()
    })
  }
  effect(
    planID: string,
    taskID: string | null,
    attemptID: string | null,
    kind: string,
    payload: unknown,
    fence: number,
  ): EffectRow {
    const baseID = fingerprint({ planID, taskID, attemptID, kind, payload })
    return this.store.fenced(this.owner, fence, (db) => {
      let id = baseID
      const existing = db
        .query<EffectRow, [string]>("SELECT * FROM runner_effects WHERE id=?")
        .get(baseID)
      if (existing) {
        // An earlier run that was superseded (its result is absent) runs again: a check on the
        // candidate, a session or prompt under the same native id.
        const runs = db
          .query<
            { count: number; closed: number },
            [number, string, string, string, string, string, string]
          >(
            `SELECT count(*) AS count,
               coalesce(sum(state='failed' AND (?=1 OR coalesce(json_extract(receipt,'$.superseded'),0)=1 OR (?='worktree-remove' AND coalesce(json_extract(receipt,'$.notSent'),0)=1))),0) AS closed
             FROM runner_effects WHERE plan_id=? AND kind=? AND payload=?
               AND (id=? OR id LIKE ?||':%')`,
          )
          .get(
            Number(isRerunnableEffect(kind)),
            kind,
            planID,
            kind,
            JSON.stringify(payload),
            baseID,
            baseID,
          )!
        if (runs.closed !== runs.count)
          throw new Error(`Existing ${kind} effect must be reconciled, never replayed`)
        id = `${baseID}:${runs.count}`
      }
      db.query("INSERT INTO runner_effects VALUES(?,?,?,?,?,'intended',?,NULL,?)").run(
        id,
        planID,
        taskID,
        attemptID,
        kind,
        JSON.stringify(payload),
        fence,
      )
      this.store.record(planID, taskID, "EFFECT_INTENDED", { effectID: id, kind, attemptID })
      return db.query<EffectRow, [string]>("SELECT * FROM runner_effects WHERE id=?").get(id)!
    })
  }
  receipt(effect: EffectRow, receipt: unknown, fence: number) {
    this.store.fenced(this.owner, fence, (db) => {
      const changed = db
        .query(
          "UPDATE runner_effects SET state=lz_runner_transition('effect',state,'completed'),receipt=? WHERE id=? AND state IN ('intended','uncertain','held')",
        )
        .run(JSON.stringify(receipt), effect.id).changes
      if (changed !== 1) return
      this.store.record(effect.plan_id, effect.task_id, "EFFECT_COMPLETED", {
        effectID: effect.id,
        kind: effect.kind,
      })
    })
  }
  /** A re-runnable effect with no receipt is replaced, not left uncertain. */
  supersedeEffect(effect: EffectRow, reason: string, fence: number) {
    this.store.fenced(this.owner, fence, (db) => {
      // What the replaced run left (an exit code, an unsettled process tree) stays as evidence.
      const changed = db
        .query(
          `UPDATE runner_effects SET state=lz_runner_transition('effect',state,'failed'),
           receipt=json_object('superseded',json('true'),'reason',?,'previous',json(receipt))
           WHERE id=? AND state IN ('intended','uncertain')`,
        )
        .run(reason, effect.id).changes
      if (changed !== 1) return
      this.store.record(effect.plan_id, effect.task_id, "EFFECT_SUPERSEDED", {
        effectID: effect.id,
        kind: effect.kind,
        reason,
      })
    })
  }
  uncertain(effect: EffectRow, error: unknown, fence: number, result?: unknown) {
    // A known failed creation stays known: a later attempt that failed to repair it proves nothing.
    const nativeFailure = ["worktree", "worktree-recovery", "graph-worktree"].includes(effect.kind)
      ? (nativeWorktreeFailureEvidence(error) ?? nativeWorktreeFailureFromReceipt(effect.receipt))
      : undefined
    const message = errorText(error)
    const retryCount = worktreeRetryOf(effect.receipt)?.count ?? 0
    const retryDelay = worktreeRetryDelays[retryCount]
    const startupRetry =
      effect.kind === "worktree" && worktreeDiskFull(message)
        ? {
            count: retryCount,
            dueAt: retryDelay === undefined ? null : this.core.now() + retryDelay,
          }
        : undefined
    const changed = this.store.fenced(
      this.owner,
      fence,
      (db) =>
        db
          .query(
            "UPDATE runner_effects SET state=lz_runner_transition('effect',state,'uncertain'),receipt=? WHERE id=? AND state IN ('intended','uncertain')",
          )
          .run(
            JSON.stringify({
              ...(!nativeFailure ? { schema: UNCERTAIN_EFFECT_RECEIPT_SCHEMA } : {}),
              error: message,
              ...(startupRetry && { startupRetry }),
              ...(result === undefined ? {} : { result }),
              ...(nativeFailure ? { nativeFailure } : {}),
            }),
            effect.id,
          ).changes,
    )
    if (changed !== 1) return
    if (startupRetry?.dueAt != null) this.deps.wakeScheduler?.(startupRetry.dueAt - this.core.now())
    // A check reads its candidate: the next pass supersedes the uncertain run and runs it again.
    if (isRerunnableEffect(effect.kind)) return
    const plan = this.store.plan(effect.plan_id)
    if (!plan || plan.state === "cancelling" || terminal.has(plan.state)) return
    if (effect.kind === "worktree-recovery" && effect.attempt_id) {
      const attempt = this.store
        .attempts(effect.plan_id)
        .find((item) => item.id === effect.attempt_id)
      const authorization = attempt ? this.startupRecoveryAuthorization(plan, attempt) : undefined
      if (
        !attempt ||
        !authorization ||
        !this.startupRecoveryAuthorityCurrent(plan, attempt, authorization)
      )
        return
    }
    {
      const reason = `Recovery uncertain for ${effect.kind} ${effect.id}: ${message}`
      const payload = JSON.parse(effect.payload) as { adoptionID?: unknown }
      if (effect.kind.startsWith("adoption-") && typeof payload.adoptionID === "string")
        this.adoptionExecution.holdAdoption(plan, payload.adoptionID, reason, "pending", fence)
      else this.hold(plan, reason, undefined)
    }
  }
}
