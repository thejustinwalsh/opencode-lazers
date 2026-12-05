import type { Database } from "bun:sqlite"
import { terminalPlanStates as terminal } from "./plan-control.ts"
import { isRerunnableEffect } from "./runtime-helpers.ts"
import type { CommandContext } from "./runtime-helpers.ts"
import { fingerprint } from "../identity.ts"
import { isTakeoverAttempt } from "../recovery/detector.ts"
import { schedulingConflict } from "./scheduling-selection.ts"
import { attemptReservationYields } from "./attempt-reservations.ts"
import { classifyChanges, type ScopeModel } from "./scope.ts"
import { proveNarrowing } from "./scope-narrowing/command.ts"
import { currentScopeInstruction, narrowedInstruction } from "./scope-narrowing/instruction.ts"
import { workerScopeKey } from "./scope-narrowing/native-entry.ts"
import { effectiveScopeModel, unconfirmedScopeAttempts } from "./scope-narrowing/model.ts"
import type { WorkerInstruction } from "./host.ts"
import type { AttemptRow, PlanRow } from "./store.ts"
import type { ArchitectOwnership } from "./architect-ownership.ts"
import type { VerificationReview } from "./verification-review.ts"
import type { RuntimeCore } from "./runtime-core.ts"

const ACTIVE_RESERVATION_STATES = ["preparing", "running", "verifying"]

/** What `CommandsScope` reads from the coordinator and its sibling modules; calls are lazy arrows. */
export type CommandsScopeDeps = {
  feedbackAvailable: VerificationReview["feedbackAvailable"]
  continueWithFeedback: VerificationReview["continueWithFeedback"]
  validArchitect: ArchitectOwnership["validArchitect"]
}

/**
 * Scope commands: amending the write scope, and the divergence decisions (send back, continue). Each
 * handler runs inside `store.command`, so none awaits. Moved out of `TaskRuntime` without rewriting; the
 * private aliases below keep the member bodies identical to what they were.
 */
export class CommandsScope {
  private readonly feedbackAvailable: CommandsScopeDeps["feedbackAvailable"]
  private readonly continueWithFeedback: VerificationReview["continueWithFeedback"]
  private readonly validArchitect: CommandsScopeDeps["validArchitect"]

  constructor(
    private readonly core: RuntimeCore,
    deps: CommandsScopeDeps,
  ) {
    this.feedbackAvailable = (...args) => deps.feedbackAvailable(...args)
    this.continueWithFeedback = deps.continueWithFeedback
    this.validArchitect = deps.validArchitect
  }

  private get projectID() {
    return this.core.projectID
  }

  private get store() {
    return this.core.store
  }

  private assertAmendmentReservations(
    planID: string,
    taskID: string,
    additions: string[],
    writers: readonly AttemptRow[],
  ): void {
    const workspaceKey = this.store.planWorkspaceKey(planID)
    const candidate = {
      shared: writers.some((attempt) => this.store.isPlanHomeWorkspace(planID, attempt.workspace)),
      scopes: additions,
      workspaceKey,
      prTargetID: this.store.prTargetID(taskID),
    }
    const conflictingAttempt = this.store.activeProjectAttempts().find(
      (other) =>
        other.task_id !== taskID &&
        ACTIVE_RESERVATION_STATES.includes(other.state) &&
        !writers.every((writer) => attemptReservationYields(this.store, other, writer)) &&
        schedulingConflict(candidate, {
          shared: this.store.isPlanHomeWorkspace(other.plan_id, other.workspace),
          scopes: this.store.effectiveReservationScope(other.task_id),
          workspaceKey: this.store.planWorkspaceKey(other.plan_id),
          prTargetID: this.store.prTargetID(other.task_id),
        }),
    )
    if (conflictingAttempt)
      throw new Error(`Scope amendment conflicts with active task ${conflictingAttempt.task_id}`)
    const conflictingAdoption = this.store.activeAdoptions().find((adoption) =>
      schedulingConflict(candidate, {
        shared: false,
        scopes: this.store.effectiveReservationScope(adoption.task_id),
        workspaceKey: this.store.planWorkspaceKey(adoption.plan_id),
        prTargetID: this.store.prTargetID(adoption.task_id),
      }),
    )
    if (conflictingAdoption)
      throw new Error(
        `Scope amendment conflicts with descendant adoption ${conflictingAdoption.task_id}`,
      )
  }

  commandAmendScope(db: Database, ctx: CommandContext, plan: PlanRow) {
    const { command, caller } = ctx
    if (
      !command.taskID ||
      (!command.scopeAdditions?.length &&
        !command.scopeRemovals?.length &&
        !command.scopeReplacement?.length) ||
      !command.reason
    )
      throw new Error("Scope amendment requires task, changed paths and reason")
    const node = this.store.nodes(plan.id).find((item) => item.task_id === command.taskID)
    if (!node || terminal.has(plan.state) || ["accepted", "incorporated"].includes(node.state))
      throw new Error("Scope amendment requires unfinished work in this plan")
    if (command.scopeReplacement)
      return this.narrowScope(db, ctx, plan, node.task_id, command.scopeReplacement)
    const previous = this.store.effectiveWriteScope(node.task_id)
    const amendment = this.store.scopeAmendment(node.task_id)
    const original =
      amendment?.baseline ?? this.store.repository.get(node.task_id)!.proposal.writeScope
    const requestedRemovals = new Set(command.scopeRemovals ?? [])
    if (original.some((path) => requestedRemovals.has(path)))
      throw new Error("Scope amendment cannot remove original task scope")
    if (command.scopeAdditions?.some((path) => requestedRemovals.has(path)))
      throw new Error("Scope amendment cannot add and remove the same pattern")
    const writeScope = [
      ...new Set([
        ...previous.filter((path) => !requestedRemovals.has(path)),
        ...(command.scopeAdditions ?? []),
      ]),
    ]
    if (writeScope.length > 100) throw new Error("Effective write scope exceeds 100 paths")
    const additions = writeScope.filter((path) => !previous.includes(path))
    const removals = previous.filter((path) => !writeScope.includes(path))
    if (!additions.length && !removals.length)
      return { status: "scope-unchanged", version: plan.version }
    const writers = this.store
      .attempts(plan.id)
      .filter((a) => a.task_id === node.task_id && ACTIVE_RESERVATION_STATES.includes(a.state))
    if (removals.length && writers.length)
      throw new Error("Scope removal requires stopped task writers")
    // Recheck only new authorization, not already-held overlapping scope. A waiting preparer
    // yields exactly as it does at prompt admission; prompted/running writers still reserve.
    if (writers.length) this.assertAmendmentReservations(plan.id, node.task_id, additions, writers)
    // Until this update reaches the live writers, what they hold is the reservation in force now,
    // which still includes a narrowing's original only while that narrowing is undelivered.
    const reservationBefore = amendment?.narrowing
      ? this.store.effectiveReservationScope(node.task_id)
      : undefined
    this.store.record(plan.id, node.task_id, "SCOPE_AMENDED", {
      additions,
      ...(removals.length ? { removals } : {}),
      writeScope,
      // A narrowing stays in force across later additions; its pending hold is re-based.
      ...(amendment?.baseline ? { baseline: amendment.baseline } : {}),
      ...(amendment?.narrowing && reservationBefore
        ? { narrowing: { ...amendment.narrowing, reservation: reservationBefore } }
        : {}),
      reason: command.reason,
      caller,
      taskRevision: this.store.repository.get(node.task_id)!.revision,
    })
    const instructionUpdates = this.intendScopeInstructions(
      db,
      plan,
      node.task_id,
      (attemptID) =>
        `Architect-authorized additive execution scope for task ${node.task_id}, revision 1, attempt ${attemptID}. The immutable specification is unchanged.\nAdded paths: ${JSON.stringify(additions)}\nAuthorized cumulative write scope: ${JSON.stringify(writeScope)}${amendment?.baseline ? "\nThis scope replaces the original write scope; nothing beside these paths and the expected create paths is implied." : ""}\nReason: ${command.reason}\nContinue in this same assigned workspace; preserve legitimate dependency/test changes. All original acceptance and verification requirements still apply. This is authorization, not evidence of acceptance.`,
    )
    db.query("UPDATE runner_plans SET version=version+1 WHERE id=?").run(plan.id)
    const continued = this.continueAfterDivergenceDecision(db, plan, node.task_id, caller)
    return {
      status: "scope-amended",
      version: plan.version + 1 + (continued ? 1 : 0),
      writeScope,
      instructionUpdates,
      ...(continued ? { continued: true } : {}),
    }
  }
  /**
   * `amend-scope` with `scopeReplacement`: the proven narrowing replaces the edit scope. The
   * instruction to each active worker commits with it; until every one completed, the store keeps
   * the previous reservation held, so the scheduler frees disjoint work only after delivery.
   */
  private narrowScope(
    db: Database,
    ctx: CommandContext,
    plan: PlanRow,
    taskID: string,
    replacement: readonly string[],
  ) {
    const { command, caller } = ctx
    const decision = proveNarrowing(this.store, ctx, plan, taskID, replacement)
    if (!decision) return this.renewNarrowing(db, ctx, plan, taskID)
    const { writeScope, removals, baseline, reservation } = decision
    const previousScope = this.store.effectiveScope(taskID)
    const effectIDs = this.intendScopeInstructions(
      db,
      plan,
      taskID,
      (attemptID) => narrowedInstruction(taskID, attemptID, writeScope, removals, command.reason!),
      undefined,
      effectiveScopeModel(
        {
          writeScope: previousScope.edit,
          createScope: previousScope.create,
          protectedScope: previousScope.protected,
        },
        { writeScope, baseline },
      ),
    )
    this.store.record(plan.id, taskID, "SCOPE_AMENDED", {
      additions: [],
      removals,
      writeScope,
      baseline,
      narrowing: { reservation, effectIDs },
      reason: command.reason,
      caller,
      taskRevision: this.store.repository.get(taskID)!.revision,
    })
    db.query("UPDATE runner_plans SET version=version+1 WHERE id=?").run(plan.id)
    return {
      status: "scope-narrowed",
      version: plan.version + 1,
      writeScope,
      removals,
      instructionUpdates: effectIDs,
    }
  }
  /**
   * The same replacement again: a live writer whose newest scope instruction settled without
   * native delivery (skipped while it was not executing, or failed) gets a fresh intent for the
   * scope in force. Pending (intended, uncertain) delivery is left to its own reconciliation.
   */
  private renewNarrowing(db: Database, ctx: CommandContext, plan: PlanRow, taskID: string) {
    const amendment = this.store.scopeAmendment(taskID)
    const owed = new Set(
      this.store
        .read((reader) => unconfirmedScopeAttempts(reader, taskID))
        .filter((attempt) => attempt.state === "completed" || attempt.state === "failed")
        .map((attempt) => attempt.id),
    )
    if (!amendment?.baseline || !owed.size)
      return { status: "scope-unchanged", version: plan.version }
    const writeScope = this.store.effectiveWriteScope(taskID)
    const instructionUpdates = this.intendScopeInstructions(
      db,
      plan,
      taskID,
      (attemptID) => narrowedInstruction(taskID, attemptID, writeScope, [], ctx.command.reason!),
      owed,
    )
    this.store.record(plan.id, taskID, "SCOPE_INSTRUCTION_RENEWED", {
      effectIDs: instructionUpdates,
      writeScope,
      reason: ctx.command.reason,
      caller: ctx.caller,
    })
    db.query("UPDATE runner_plans SET version=version+1 WHERE id=?").run(plan.id)
    return {
      status: "scope-instruction-renewed",
      version: plan.version + 1,
      writeScope,
      instructionUpdates,
    }
  }
  /**
   * Commits one keyed scope instruction per prompted active attempt of the task; the fenced
   * runtime delivers it to the exact worker session and recovers lost replies.
   */
  private intendScopeInstructions(
    db: Database,
    plan: PlanRow,
    taskID: string,
    text: (attemptID: string) => string,
    only?: ReadonlySet<string>,
    scope: ScopeModel = this.store.effectiveScope(taskID),
  ): string[] {
    const effects = this.store.effects(plan.id)
    const ids: string[] = []
    for (const attempt of this.store.attempts(plan.id).filter(
      (item) =>
        item.task_id === taskID &&
        // The Architect works a takeover attempt itself: there is no worker session to instruct.
        !isTakeoverAttempt(item.policy) &&
        (!only || only.has(item.id)) &&
        (["running", "verifying"].includes(item.state) ||
          (item.state === "preparing" &&
            effects.some(
              (effect) =>
                effect.attempt_id === item.id &&
                (effect.kind === "prompt" || effect.kind === "scope-instruction") &&
                effect.state !== "failed",
            ))),
    )) {
      const payload: WorkerInstruction = {
        sessionID: attempt.session_id,
        attemptID: attempt.id,
        projectID: this.projectID,
        directory: attempt.workspace,
        // One native entry per attempt: each instruction upserts the whole scope in force, so an
        // earlier wider entry cannot outlive a narrowing.
        key: workerScopeKey(attempt.id),
        text: `${text(attempt.id)}\n\n${currentScopeInstruction(taskID, attempt.id, scope)}`,
      }
      const kind = "scope-instruction"
      // The plan version names this command's operation: the same scope sent again by a later
      // command is a new intent, while an exact request replay returns its recorded result.
      const id = fingerprint({
        planID: plan.id,
        taskID,
        attemptID: attempt.id,
        kind,
        payload,
        planVersion: plan.version,
      })
      // Command authorization and native-update intent commit atomically.
      // The fenced runtime owns delivery and recovery, including lost replies.
      db.query("INSERT INTO runner_effects VALUES(?,?,?,?,?,'intended',?,NULL,0)").run(
        id,
        plan.id,
        taskID,
        attempt.id,
        kind,
        JSON.stringify(payload),
      )
      this.store.record(plan.id, taskID, "EFFECT_INTENDED", {
        effectID: id,
        kind,
        attemptID: attempt.id,
      })
      ids.push(id)
    }
    return ids
  }
  /** The undecided divergence this plan is held on for the task, if any. */
  divergenceHold(plan: PlanRow, taskID: string | undefined) {
    if (!taskID || plan.state !== "blocked") return undefined
    const wait = this.store.latestTransition<{
      kind?: string
      reason: string
      attemptID: string
      paths?: string[]
    }>(plan.id, taskID, "SCOPE_DECISION_REQUIRED")
    return wait?.kind === "divergence" && wait.reason === plan.reason ? wait : undefined
  }
  /**
   * The Architect sends a held, verified divergence back (`retained-repair`): the attempt moves to
   * the task's one repair, whose prompt carries the out-of-scope paths and the Architect's reason.
   * With no repair left it is refused; amend-scope or cancel remain the exits.
   */
  commandSendBackDivergence(db: Database, ctx: CommandContext, plan: PlanRow) {
    const { command, caller, ownerSession } = ctx
    const wait = this.divergenceHold(plan, command.taskID)
    if (!wait || !ownerSession || !this.validArchitect(ownerSession) || caller !== plan.owner)
      throw new Error("Sending back a divergence requires the current Architect owner")
    const attempt = this.store
      .attempts(plan.id)
      .filter((item) => item.task_id === command.taskID)
      .at(-1)
    if (
      !attempt ||
      attempt.id !== wait.attemptID ||
      attempt.id !== command.attemptID ||
      attempt.state !== "verifying" ||
      attempt.artifact !== command.artifact ||
      !command.reason?.trim()
    )
      throw new Error("Send-back must name the held attempt, its exact artifact and a reason")
    if (!this.feedbackAvailable(attempt))
      throw new Error(
        "The task's one repair is spent; accept the divergence with amend-scope or cancel",
      )
    const reason = `Scope divergence sent back by the Architect: ${command.reason}`
    this.continueWithFeedback(plan, attempt, reason, "architect")
    this.store.record(plan.id, attempt.task_id, "SCOPE_SENT_BACK", {
      attemptID: attempt.id,
      reason: command.reason,
      caller,
    })
    db.query(
      "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'running'),reason=NULL,version=version+1 WHERE id=?",
    ).run(plan.id)
    return { status: "scope-sent-back", attemptID: attempt.id, version: plan.version + 1 }
  }
  /**
   * An amendment that covers every path of an undecided divergence is the decision: the held,
   * already-verified candidate continues to acceptance without a separate reconcile. Anything else
   * outstanding (protected hold, uncovered paths, pending effects) still waits for reconcile.
   */
  continueAfterDivergenceDecision(
    db: Database,
    plan: PlanRow,
    taskID: string,
    caller: string,
  ): boolean {
    const current = this.store.plan(plan.id)!
    const wait = this.store.latestTransition<{
      kind?: string
      reason: string
      divergences?: { path: string; status: "added" | "modified" | "deleted" }[]
    }>(plan.id, taskID, "SCOPE_DECISION_REQUIRED")
    if (
      current.state !== "blocked" ||
      wait?.kind !== "divergence" ||
      wait.reason !== current.reason ||
      !wait.divergences?.length
    )
      return false
    const model = this.store.effectiveScope(taskID)
    const open = classifyChanges(wait.divergences, model).some(
      (change) => change.class === "divergence" || change.class === "protected",
    )
    if (open) return false
    if (
      this.store
        .effects(plan.id)
        .some(
          (e) =>
            ["intended", "uncertain"].includes(e.state) &&
            !isRerunnableEffect(e.kind) &&
            e.kind !== "scope-instruction",
        )
    )
      return false
    db.query(
      "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'running'),reason=NULL,version=version+1 WHERE id=?",
    ).run(plan.id)
    this.store.record(plan.id, null, "RECONCILE_REQUESTED", {
      caller,
      verificationEpoch: this.store.plan(plan.id)!.version,
      cause: "scope-divergence-decision",
    })
    return true
  }
}
