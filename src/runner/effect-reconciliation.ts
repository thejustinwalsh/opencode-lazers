import { rebindCompletionRoute, stagedCompletion } from "./task-completion.ts"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { finishWorktreeBranch } from "./plan-workspace/worktree-branch.ts"
import { gitAsync, worktreeListPorcelain } from "./artifacts.ts"
import { isStartupWorktreeCandidate, startupWorktreeCandidates } from "./startup-recovery.ts"
import { terminalPlanStates as terminal } from "./plan-control.ts"
import { errorText, messageID, isRerunnableEffect, pathEntryExists } from "./runtime-helpers.ts"
import { fingerprint } from "../identity.ts"
import { isTakeoverAttempt } from "../recovery/detector.ts"
import { checkResourcesSettled } from "./artifacts.ts"
import type { RunnerCheckReceipt } from "./artifacts.ts"
import { checkSucceeded } from "./checks.ts"
import { protectedPaths } from "./scope.ts"
import type { WorkerInstruction } from "./host.ts"
import { hostMessageByID } from "./host-reads.ts"
import {
  nativeWorktreeFailureFromReceipt,
  worktreeRetryOf,
  type WorktreeRetry,
} from "./startup-recovery.ts"
import type { Dispatch } from "./dispatch.ts"
import { forgetVerificationActivity, verificationActivityKey } from "./verification-activities.ts"
import { matchesAttemptWorkerAgent } from "./worker-agent.ts"
import { sameNativeModel } from "./model-route.ts"
import { attemptModel } from "./attempt-model.ts"
import type { CheckActivities } from "./check-activities.ts"
import type { EffectRow } from "./store.ts"
import type { VerificationReview } from "./verification-review.ts"
import type { RetickRequest } from "./runtime-core.ts"
import type { RuntimeJournal } from "./runtime-journal.ts"
import type { RuntimeCore } from "./runtime-core.ts"

type AdoptionSetupEffectPayload = {
  workspace: string
  artifact: string
  identity: string
  environmentIdentity?: string
  receiptPath: string
  check: { id: string; command: string }
}

/** What `EffectReconciliation` reads from the coordinator and its sibling modules; calls are lazy arrows. */
export type EffectReconciliationDeps = {
  supersedeEffect: RuntimeJournal["supersedeEffect"]
  uncertain: RuntimeJournal["uncertain"]
  hold: RuntimeJournal["hold"]
  failAttempt: VerificationReview["failAttempt"]
  receipt: RuntimeJournal["receipt"]
  checkActivity: CheckActivities["checkActivity"]
  resumeStartupRecovery: (
    effect: EffectRow,
    fence: number,
    workspace: string,
    startupRecoveryReason: string,
  ) => void
  requestRetick: RetickRequest
  wakeScheduler?: (delay: number) => void
  preparationAllowed: Dispatch["preparationAllowed"]
}

/**
 * Effect reconciliation: replaying or settling an effect left intended or uncertain, by kind, and
 * settling a matched check. Moved out of `TaskRuntime` without rewriting, except that the two
 * `this.requestRetick()` writes became `this.requestRetick()`; the private aliases below keep
 * the member bodies identical to what they were.
 */
export class EffectReconciliation {
  private readonly supersedeEffect: EffectReconciliationDeps["supersedeEffect"]
  private readonly uncertain: EffectReconciliationDeps["uncertain"]
  private readonly failAttempt: EffectReconciliationDeps["failAttempt"]
  private readonly hold: EffectReconciliationDeps["hold"]
  private readonly receipt: EffectReconciliationDeps["receipt"]
  private readonly checkActivity: EffectReconciliationDeps["checkActivity"]
  private readonly resumeStartupRecovery: EffectReconciliationDeps["resumeStartupRecovery"]
  private readonly requestRetick: EffectReconciliationDeps["requestRetick"]

  constructor(
    private readonly core: RuntimeCore,
    private readonly deps: EffectReconciliationDeps,
  ) {
    this.supersedeEffect = (...args) => deps.supersedeEffect(...args)
    this.uncertain = (...args) => deps.uncertain(...args)
    this.failAttempt = (...args) => deps.failAttempt(...args)
    this.hold = (...args) => deps.hold(...args)
    this.receipt = (...args) => deps.receipt(...args)
    this.checkActivity = (...args) => deps.checkActivity(...args)
    this.resumeStartupRecovery = (...args) => deps.resumeStartupRecovery(...args)
    this.requestRetick = deps.requestRetick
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

  private get projectID() {
    return this.core.projectID
  }

  private get progress() {
    return this.core.progress
  }

  async reconcileEffect(effect: EffectRow, fence: number) {
    const payload = JSON.parse(effect.payload)
    try {
      if (await this.reconcileEffectByKind(effect, payload, fence)) return
      if (this.attemptStopped(effect)) {
        // A cancelled or failed attempt sends nothing more; a takeover or retry replaced it.
        this.supersedeEffect(effect, "Its attempt no longer executes", fence)
        return
      }
      if (isRerunnableEffect(effect.kind)) {
        // A check reads its candidate: without a settled receipt it simply runs again.
        this.forgetCheckActivity(effect, { effectID: effect.id, payload: effect.payload })
        this.supersedeEffect(effect, "No settled receipt was recorded; the check re-runs", fence)
        this.requestRetick()
        return
      }
      if (effect.state !== "uncertain")
        this.uncertain(
          effect,
          "No conclusive host/artifact receipt; effect was not repeated",
          fence,
        )
      else this.holdRunning(effect)
    } catch (error) {
      if (isRerunnableEffect(effect.kind)) {
        this.supersedeEffect(effect, `The check re-runs: ${errorText(error)}`, fence)
        this.requestRetick()
      } else if (effect.state !== "uncertain") this.uncertain(effect, error, fence)
      else this.holdRunning(effect)
    }
  }
  private attemptStopped(effect: EffectRow): boolean {
    const attempt = this.store
      .attempts(effect.plan_id)
      .find((item) => item.id === effect.attempt_id)
    return Boolean(
      attempt &&
      DISPATCH_EFFECT_KINDS.includes(effect.kind) &&
      ["cancelled", "failed", "exhausted"].includes(attempt.state),
    )
  }
  /** A plan set running again over an effect that still cannot settle is held, never silent. */
  private holdRunning(effect: EffectRow) {
    const plan = this.store.plan(effect.plan_id)
    const current = this.store.effects(effect.plan_id).find((item) => item.id === effect.id)
    if (plan?.state !== "running" || current?.state !== "uncertain") return
    const recorded = JSON.parse(current.receipt ?? "{}") as { error?: unknown }
    this.hold(
      plan,
      `Recovery uncertain for ${effect.kind} ${effect.id}: ${typeof recorded.error === "string" ? recorded.error : "No conclusive host/artifact receipt; effect was not repeated"}`,
    )
  }
  /** True when the effect's kind settled it; false leaves the generic no-receipt handling to run. */
  async reconcileEffectByKind(effect: EffectRow, payload: any, fence: number): Promise<boolean> {
    if (effect.kind === "adoption-profile-setup")
      return this.reconcileAdoptionProfileSetup(
        effect,
        payload as AdoptionSetupEffectPayload,
        fence,
      )
    if (effect.kind === "scope-instruction")
      return this.reconcileScopeInstruction(effect, payload as WorkerInstruction, fence)
    if (effect.kind === "session") return this.reconcileSessionEffect(effect, payload, fence)
    if (effect.kind === "prompt") return this.reconcilePromptEffect(effect, payload, fence)
    if (WORKTREE_EFFECT_KINDS.includes(effect.kind))
      return this.reconcileWorktreeEffect(effect, payload, fence)
    if (
      effect.kind === "mechanical-fix" ||
      effect.kind.startsWith("verify:") ||
      effect.kind.startsWith("graph-verify:")
    )
      return this.reconcileCheckEffect(effect, payload, fence)
    return false
  }

  private async reconcileAdoptionProfileSetup(
    effect: EffectRow,
    payload: AdoptionSetupEffectPayload,
    fence: number,
  ): Promise<boolean> {
    const activityIdentity = { effectID: effect.id, payload: effect.payload }
    const activity = this.checkActivity(effect.id, activityIdentity)
    if (activity?.state === "running") return true

    const summary = activity?.summary as { settlementProblem?: string } | undefined
    if (activity?.state === "completed" && summary?.settlementProblem !== undefined) {
      // Keep the durable effect uncertain. A typed installer-tree failure is not a retryable
      // setup failure and cannot authorize workspace cleanup.
      throw new Error(summary.settlementProblem)
    }
    const check = readCheckReceipt(payload)
    if (
      check &&
      checkSucceeded(check) &&
      (payload.environmentIdentity === undefined ||
        check.environmentIdentity === payload.environmentIdentity) &&
      (await this.checkReceiptMatchesEffect(effect, payload, check))
    )
      return this.settleMatchedCheck(effect, check, fence, activityIdentity)

    // A settled, cancelled installer may have left partial dependencies. Record that run as
    // failed, then let adoption create a fresh effect; never replay over a live/unknown writer.
    if (activity?.state === "completed" && summary && summary.settlementProblem === undefined) {
      this.store.fenced(this.owner, fence, (db) => {
        const changed = db
          .query(
            "UPDATE runner_effects SET state=lz_runner_transition('effect',state,'failed'),receipt=? WHERE id=? AND state IN ('intended','uncertain','held')",
          )
          .run(
            JSON.stringify({
              setup: payload,
              error: "Setup activity settled without a success receipt",
            }),
            effect.id,
          ).changes
        if (changed)
          this.store.record(effect.plan_id, effect.task_id, "EFFECT_FAILED", {
            effectID: effect.id,
            kind: effect.kind,
            error: "Setup activity settled without a success receipt",
          })
      })
      this.requestRetick()
      return true
    }
    return false
  }
  async reconcileScopeInstruction(
    effect: EffectRow,
    update: WorkerInstruction,
    fence: number,
  ): Promise<boolean> {
    const attempt = this.store
      .attempts(effect.plan_id)
      .find((item) => item.id === effect.attempt_id)
    const plan = this.store.plan(effect.plan_id)!
    if (
      !attempt ||
      attempt.task_id !== effect.task_id ||
      update.attemptID !== attempt.id ||
      update.sessionID !== attempt.session_id ||
      update.directory !== attempt.workspace ||
      update.projectID !== this.projectID
    )
      throw new Error("Scope instruction no longer matches its owned attempt")
    if (isTakeoverAttempt(attempt.policy)) {
      this.receipt(
        effect,
        {
          skipped: true,
          reason: "The Architect works this attempt; there is no native worker to instruct",
          sessionID: update.sessionID,
          key: update.key,
        },
        fence,
      )
      return true
    }
    // One native entry carries the attempt's whole scope; a newer instruction replaces this one,
    // so this older text is never written over it. Settled as skipped, not as delivered.
    const newest = this.store
      .effects(effect.plan_id)
      .filter((item) => item.kind === "scope-instruction" && item.attempt_id === attempt.id)
      .at(-1)
    if (newest && newest.id !== effect.id) {
      this.receipt(
        effect,
        {
          skipped: true,
          reason: "Superseded by a newer scope instruction",
          supersededBy: newest.id,
          sessionID: update.sessionID,
          key: update.key,
        },
        fence,
      )
      return true
    }
    if (
      plan.state === "cancelling" ||
      terminal.has(plan.state) ||
      !["preparing", "running", "verifying"].includes(attempt.state)
    ) {
      this.receipt(
        effect,
        {
          skipped: true,
          reason: "Attempt no longer executing",
          sessionID: update.sessionID,
          key: update.key,
        },
        fence,
      )
      return true
    }
    await this.host.updateInstruction(update)
    this.receipt(
      effect,
      {
        sessionID: update.sessionID,
        key: update.key,
        nativeEntryConfirmed: true,
        modelConsumption: "unknown",
      },
      fence,
    )
    return true
  }
  async reconcileSessionEffect(effect: EffectRow, payload: any, fence: number): Promise<boolean> {
    const session = await this.host.session(payload.sessionID)
    if (!session) {
      if (!this.mayRunAgain(effect)) return false
      this.supersedeEffect(effect, "The host has no such session; it is created again", fence)
      return true
    }
    this.receipt(effect, { sessionID: session.id, reconciled: true }, fence)
    return true
  }
  async reconcilePromptEffect(effect: EffectRow, payload: any, fence: number): Promise<boolean> {
    // One point read answers both checks below.
    const delivered = await hostMessageByID(this.host, payload.sessionID, payload.messageID)
    if (delivered) {
      this.receipt(
        effect,
        {
          messageID: payload.messageID,
          ...(effect.task_id ? { taskID: effect.task_id } : {}),
          ...(typeof payload.repairID === "string" ? { repairID: payload.repairID } : {}),
          ...(typeof payload.repairMessageID === "string"
            ? { repairMessageID: payload.repairMessageID }
            : {}),
          ...(typeof payload.continuedFromInputID === "string"
            ? { continuedFromInputID: payload.continuedFromInputID }
            : {}),
          reconciled: true,
        },
        fence,
      )
      return true
    }
    // These adapter guards throw before ctx.session.prompt. Record the
    // conclusive non-dispatch so reconciliation can retry the same worker.
    if (
      [
        "Worker session is not in its assigned worktree",
        "Worker prompt target is not the exact assigned session and route",
      ].includes(JSON.parse(effect.receipt ?? "{}").error)
    ) {
      this.store.fencedAtomic(this.owner, fence, (db) => {
        const replacementMessageID = messageID()
        db.query(
          "UPDATE runner_effects SET state=lz_runner_transition('effect',state,'failed'),receipt=? WHERE id=?",
        ).run(
          JSON.stringify({
            notSent: true,
            reason: "Native prompt guard prevented dispatch",
          }),
          effect.id,
        )
        const attempt = this.store.attempt(effect.attempt_id!)
        if (!attempt || attempt.message_id !== payload.messageID) return
        db.query("UPDATE runner_attempts SET message_id=? WHERE id=?").run(
          replacementMessageID,
          attempt.id,
        )
        if (stagedCompletion(attempt))
          rebindCompletionRoute(
            db,
            attempt.id,
            attempt.message_id,
            replacementMessageID,
            attempt.message_id,
            replacementMessageID,
          )
        this.store.record(effect.plan_id, effect.task_id, "PROMPT_NOT_DISPATCHED", {
          effectID: effect.id,
          attemptID: effect.attempt_id,
          sessionID: payload.sessionID,
          workspace: payload.workspace,
          previousMessageID: payload.messageID,
          messageID: replacementMessageID,
          ...(typeof payload.repairID === "string" ? { repairID: payload.repairID } : {}),
          continuation: "new durable message after native prompt guard",
        })
      })
      return true
    }
    return this.runPromptAgain(effect, payload, fence)
  }
  /**
   * The message is in neither the transcript nor, with nothing pending, the inbox. An idle worker
   * of this attempt is prompted again with the same id, which OpenCode admits once. A busy,
   * waiting or foreign session is left alone.
   */
  private async runPromptAgain(effect: EffectRow, payload: any, fence: number): Promise<boolean> {
    if (!this.mayRunAgain(effect)) return false
    const session = await this.host.session(payload.sessionID)
    const attempt = this.store
      .attempts(effect.plan_id)
      .find((item) => item.id === effect.attempt_id)
    if (!attempt || !this.mayRunAgain(effect)) return false
    if (!session) {
      this.supersedeEffect(effect, "The worker session no longer exists", fence)
      this.failAttempt(
        this.store.plan(effect.plan_id)!,
        attempt,
        "Owned worker session definitively missing",
      )
      return true
    }
    if (
      session.archived ||
      session.busy ||
      session.pendingInput ||
      session.observationUnstable ||
      (session.pendingPermissions ?? 0) > 0 ||
      (session.pendingForms ?? 0) > 0 ||
      session.projectID !== this.projectID ||
      session.directory !== attempt.workspace ||
      !matchesAttemptWorkerAgent(
        session.agent,
        attempt.policy,
        this.store.plan(effect.plan_id)?.body,
      ) ||
      !sameNativeModel(session.model, attemptModel(this.store, attempt)) ||
      session.metadata?.lazersAttemptID !== attempt.id
    )
      return false
    this.supersedeEffect(effect, "The host has no such input; it is sent again", fence)
    return true
  }
  /**
   * An interrupted or re-requested effect of live work, on a running plan. A review worktree belongs
   * to its review, which runs on an accepted plan too.
   */
  private mayRunAgain(effect: EffectRow): boolean {
    return (
      effect.state === "intended" &&
      (effect.kind === "integration-review-worktree" ||
        this.store.plan(effect.plan_id)?.state === "running") &&
      !this.attemptStopped(effect)
    )
  }
  async reconcileWorktreeEffect(effect: EffectRow, payload: any, fence: number): Promise<boolean> {
    const nativeFailure = effect.kind.startsWith("adoption-")
      ? undefined
      : nativeWorktreeFailureFromReceipt(effect.receipt)
    const retry =
      effect.kind === "worktree" && effect.state === "uncertain"
        ? worktreeRetryOf(effect.receipt)
        : undefined
    const startupRecoveryReason = retry
      ? (this.store.plan(effect.plan_id)?.reason ?? undefined)
      : startupWorktreeRecoveryReason(effect, nativeFailure)
    const retryWorkspace =
      retry && (retry.reserved || retry.dueAt !== null)
        ? await this.retryStartupWorktree(effect, payload, fence, retry)
        : undefined
    if (retryWorkspace === false) return true
    // A typed native failure is affirmative terminal evidence, not a lost
    // success response. It can never be promoted to a ready workspace.
    if (!retryWorkspace && (nativeFailure || retry) && effect.state === "uncertain") return false
    if (
      effect.kind.startsWith("adoption-") &&
      effect.state === "intended" &&
      !this.store.activeAdoptions(effect.plan_id).some((item) => item.id === payload.adoptionID)
    ) {
      this.supersedeEffect(effect, "Its adoption has ended", fence)
      return true
    }
    const workspace =
      retryWorkspace ?? (await this.resolveWorktreeEffect(effect, payload, nativeFailure))
    if (!workspace) return false
    const finalized = await this.finalizeWorktreeEffectBranch(
      effect,
      payload,
      workspace,
      startupRecoveryReason,
      fence,
    )
    if (!finalized) return false
    this.recordReconciledWorktree(effect, payload, workspace, fence)
    if (startupRecoveryReason && effect.attempt_id)
      this.resumeStartupRecovery(effect, fence, workspace, startupRecoveryReason)
    return true
  }

  private recordReconciledWorktree(
    effect: EffectRow,
    payload: { base: string; branchName?: string; adoptionID?: string },
    workspace: string,
    fence: number,
  ) {
    if (effect.attempt_id)
      this.store.fenced(this.owner, fence, (db) =>
        db
          .query("UPDATE runner_attempts SET workspace=? WHERE id=?")
          .run(workspace, effect.attempt_id!),
      )
    this.receipt(
      effect,
      {
        workspace,
        base: payload.base,
        reconciled: true,
        ...(payload.branchName ? { branchName: payload.branchName } : {}),
      },
      fence,
    )
    if (effect.kind.startsWith("adoption-") && typeof payload.adoptionID === "string")
      this.store.setAdoptionWorkspace(
        payload.adoptionID,
        effect.kind === "adoption-task-worktree" ? "task" : "combined",
        workspace,
        { owner: this.owner, value: fence },
      )
  }

  private startupRetryPlan(effect: EffectRow) {
    const plan = this.store.plan(effect.plan_id)
    if (!plan || this.store.effectiveDispatchPause(plan.id)) return
    if (plan.state === "running") return plan
    if (
      plan.state === "blocked" &&
      plan.reason?.startsWith(`Recovery uncertain for worktree ${effect.id}: `)
    )
      return plan
  }

  private startupRetryBinding(effect: EffectRow, payload: { workspace: string; base: string }) {
    const plan = this.startupRetryPlan(effect)
    const attempt = this.store.attempt(effect.attempt_id ?? "")
    return plan &&
      attempt?.state === "preparing" &&
      attempt.plan_id === plan.id &&
      attempt.task_id === effect.task_id &&
      attempt.workspace === payload.workspace &&
      attempt.base_commit === payload.base &&
      this.deps.preparationAllowed(attempt)
      ? { plan, attempt }
      : undefined
  }

  private async startupRetryBlocker(
    effect: EffectRow,
    payload: { workspace: string },
    sessionID: string,
  ) {
    const worker = await this.host.session(sessionID)
    const { present, leftovers } = await this.observeWorktrees(effect, payload)
    const paths = [...present, ...leftovers]
    if (paths.length)
      return `Checkout path ${paths.join(", ")} is still present or listed and was preserved; disk-full retry requires current absence`
    if (worker)
      return `Worker session ${sessionID} already exists; disk-full retry cannot recreate its checkout`
  }

  private async retryStartupWorktree(
    effect: EffectRow,
    payload: { workspace: string; base: string },
    fence: number,
    retry: WorktreeRetry,
  ): Promise<string | false | undefined> {
    const binding = this.startupRetryBinding(effect, payload)
    if (!binding) return undefined
    const { plan, attempt } = binding
    const wait = (retry.dueAt ?? 0) - this.core.now()
    if (wait > 0) {
      this.deps.wakeScheduler?.(wait)
      return false
    }
    const blocker = await this.startupRetryBlocker(effect, payload, attempt.session_id)
    const reserved = this.store.fencedAtomic(this.owner, fence, (db) => {
      const current = this.startupRetryBinding(effect, payload)
      if (
        current?.attempt.id !== attempt.id ||
        current.attempt.session_id !== attempt.session_id ||
        current.attempt.message_id !== attempt.message_id ||
        current.plan.version !== plan.version
      )
        return false
      const pending = db
        .query<{ receipt: string | null }, [string]>(
          "SELECT receipt FROM runner_effects WHERE id=? AND state='uncertain'",
        )
        .get(effect.id)
      // Compare the slot, not unrelated receipt fields. This read and the reservation
      // below share the same fenced write transaction.
      if (!matchesStartupRetrySlot(pending?.receipt ?? null, retry)) return false
      // Neither a registered worktree nor a partial directory proves setup completed.
      if (blocker) {
        this.hold(current.plan, `Recovery uncertain for worktree ${effect.id}: ${blocker}`)
        return false
      }
      // A restart continues the already charged slot after observing absence again.
      if (retry.reserved) return true
      return (
        db
          .query(
            `UPDATE runner_effects SET receipt=json_set(json_remove(receipt,'$.nativeFailure'),'$.startupRetry',json(?))
             WHERE id=? AND state='uncertain'`,
          )
          .run(JSON.stringify({ count: retry.count + 1, dueAt: null, reserved: true }), effect.id)
          .changes === 1
      )
    })
    if (!reserved) return false
    try {
      return await this.createWorktreeAgain(payload)
    } catch (error) {
      const current = this.store.effects(effect.plan_id).find((row) => row.id === effect.id)
      if (current) this.uncertain(current, error, fence)
      return false
    }
  }

  private async resolveWorktreeEffect(
    effect: EffectRow,
    payload: { workspace: string; base: string; branchName?: string },
    nativeFailure: ReturnType<typeof nativeWorktreeFailureFromReceipt>,
  ) {
    const { present, leftovers } = await this.observeWorktrees(effect, payload)
    if (this.mayRunAgain(effect)) {
      if (leftovers.length)
        throw new Error(`${leftovers.join(", ")} exists but is not a worktree; it was preserved`)
      if (nativeFailure && present.length)
        return this.repairFailedWorktree(effect, payload, present)
      if (!present.length) return this.createWorktreeAgain(payload)
    }
    const candidates = await worktreeReconcileCandidates(effect, payload, present)
    return candidates.length === 1 ? candidates[0] : undefined
  }

  private async finalizeWorktreeEffectBranch(
    effect: EffectRow,
    payload: { base: string; branchName?: string },
    workspace: string,
    startupRecoveryReason: string | undefined,
    fence: number,
  ) {
    if (typeof payload.branchName !== "string") return true
    const mayFinalize = () =>
      this.store.fenced(this.owner, fence, () => {
        const current = this.store.plan(effect.plan_id)
        const attempt = this.store
          .attempts(effect.plan_id)
          .find((item) => item.id === effect.attempt_id)
        return (
          attempt?.state === "preparing" &&
          !this.attemptStopped(effect) &&
          (current?.state === "running" ||
            (current?.state === "blocked" && current.reason === startupRecoveryReason))
        )
      })
    if (!mayFinalize()) return false
    await finishWorktreeBranch(workspace, payload.base, payload.branchName, mayFinalize)
    return true
  }
  /** What exists at the reserved path: worktrees OpenCode or Git lists, and any other entry. */
  private async observeWorktrees(
    effect: EffectRow,
    payload: { workspace: string },
  ): Promise<{ present: string[]; leftovers: string[] }> {
    const native = await this.host.worktrees()
    const listed = (await worktreeListPorcelain(this.core.directory))
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length))
    const present = new Map<string, string>()
    for (const directory of [...native, ...listed])
      if (worktreeEffectMatches(effect, payload, directory)) {
        const path = realPath(directory)
        if (!present.has(path)) present.set(path, directory)
      }
    const leftovers = startupWorktreeCandidates(payload.workspace).filter(
      (path) =>
        worktreeEffectMatches(effect, payload, path) &&
        pathEntryExists(path) &&
        !present.has(realPath(path)),
    )
    return { present: [...present.values()], leftovers }
  }
  /**
   * Creation failed after making the directory, so its setup never finished. While it is still the
   * untouched base and no worker exists, it is removed without force and created again, which runs
   * the setup again. Anything else in it is preserved and stays held.
   */
  private async repairFailedWorktree(
    effect: EffectRow,
    payload: { workspace: string; base: string },
    present: readonly string[],
  ) {
    const attempt = this.store
      .attempts(effect.plan_id)
      .find((item) => item.id === effect.attempt_id)
    const directory = present[0]!
    if (present.length !== 1)
      throw new Error(`Several worktrees hold the reserved path: ${present.join(", ")}`)
    if (attempt && (await this.host.session(attempt.session_id)))
      throw new Error(`Worktree setup failed and a worker session already uses ${directory}`)
    if (
      (await gitAsync(directory, ["rev-parse", "HEAD"])) !== payload.base ||
      (await gitAsync(directory, ["status", "--porcelain", "--untracked-files=all"]))
    )
      throw new Error(`Worktree setup failed and ${directory} holds changes; it was preserved`)
    if (!this.mayRunAgain(effect)) return undefined
    await this.host.removeWorktree(directory)
    return this.createWorktreeAgain(payload)
  }
  /** Nothing exists at the reserved path: the same worktree is created there. */
  private async createWorktreeAgain(payload: { workspace: string; base: string }) {
    const workspace = await this.host.worktree({ directory: payload.workspace, base: payload.base })
    if ((await gitAsync(workspace, ["rev-parse", "HEAD"])) !== payload.base)
      throw new Error("Host worktree did not use the admitted starting revision")
    return workspace
  }
  /** Drops the in-memory activity record of a check the reconciler has now settled. */
  forgetCheckActivity(effect: EffectRow, activityIdentity: unknown) {
    forgetVerificationActivity(
      verificationActivityKey(this.store.repository.path, effect.id),
      fingerprint(activityIdentity),
    )
  }
  /** Settles a check effect from its in-memory activity and the receipt the subprocess left. */
  async reconcileCheckEffect(effect: EffectRow, payload: any, fence: number): Promise<boolean> {
    const activityIdentity = { effectID: effect.id, payload: effect.payload }
    const activity = this.checkActivity(effect.id, activityIdentity)
    if (activity?.state === "running") return true
    const check = readCheckReceipt(payload)
    if (check && (await this.checkReceiptMatchesEffect(effect, payload, check)))
      return this.settleMatchedCheck(effect, check, fence, activityIdentity)
    return false
  }
  async checkReceiptMatchesEffect(
    effect: EffectRow,
    payload: any,
    check: RunnerCheckReceipt,
  ): Promise<boolean> {
    if (effect.kind !== "mechanical-fix")
      return (
        check.id === payload.check.id &&
        check.artifact === payload.artifact &&
        check.cwd === payload.workspace &&
        check.command === payload.check.command &&
        check.inputIdentity === payload.identity
      )
    const preparation = check.preparation
    return (
      check.id === payload.check.id &&
      check.command === payload.command &&
      check.cwd === payload.workspace &&
      check.artifact === payload.baseCommit &&
      check.inputIdentity === payload.inputFingerprint &&
      check.environmentIdentity === payload.environmentIdentity &&
      preparation !== undefined &&
      preparation.inputFingerprint === payload.inputFingerprint &&
      JSON.stringify(preparation.paths) === JSON.stringify(payload.paths) &&
      !protectedPaths(preparation.paths, this.store.effectiveScope(effect.task_id!)).length
    )
  }
  /** A completed, settled receipt completes the effect; an aborted or unsettled one does not. */
  settleMatchedCheck(
    effect: EffectRow,
    check: RunnerCheckReceipt,
    fence: number,
    activityIdentity: unknown,
  ): boolean {
    if (check.aborted || !checkResourcesSettled(check)) return false
    if (effect.kind.startsWith("verify:") && effect.attempt_id && effect.task_id)
      this.recordVerificationEvidence(effect, check)
    this.receipt(effect, { check, reconciled: true }, fence)
    this.requestRetick()
    this.forgetCheckActivity(effect, activityIdentity)
    return true
  }
  recordVerificationEvidence(effect: EffectRow, check: RunnerCheckReceipt) {
    try {
      this.progress.recordVerification(effect.attempt_id!, effect.id, check)
    } catch {
      // The runner receipt remains authoritative if progress annotation fails.
    }
    this.store.atomic((db) =>
      db
        .query(
          "INSERT OR IGNORE INTO runner_evidence(id,plan_id,task_id,attempt_id,assertion_id,kind,artifact,body,created_at) VALUES(?,?,?,?,NULL,'verification',?,?,?)",
        )
        .run(
          effect.id,
          effect.plan_id,
          effect.task_id,
          effect.attempt_id,
          check.artifact,
          JSON.stringify(check),
          Date.now(),
        ),
    )
  }
}

/** What starts one attempt's worker; moot once that attempt has stopped. */
const DISPATCH_EFFECT_KINDS = ["worktree", "worktree-recovery", "session", "prompt"]

const WORKTREE_EFFECT_KINDS = [
  "worktree",
  "worktree-recovery",
  "graph-worktree",
  "adoption-task-worktree",
  "adoption-combined-worktree",
]

/** The blocked-plan reason startup recovery wrote for an uncertain worktree effect, if any. */
function startupWorktreeRecoveryReason(
  effect: EffectRow,
  nativeFailure: ReturnType<typeof nativeWorktreeFailureFromReceipt>,
): string | undefined {
  if (
    !["worktree", "worktree-recovery"].includes(effect.kind) ||
    effect.state !== "uncertain" ||
    !effect.receipt ||
    nativeFailure
  )
    return undefined
  try {
    const receipt = JSON.parse(effect.receipt) as { error?: unknown }
    return typeof receipt.error === "string"
      ? `Recovery uncertain for ${effect.kind} ${effect.id}: ${receipt.error}`
      : undefined
  } catch {
    return undefined
  }
}

function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function matchesStartupRetrySlot(receipt: string | null, expected: WorktreeRetry) {
  const current = worktreeRetryOf(receipt)
  return (
    current?.count === expected.count &&
    current.dueAt === expected.dueAt &&
    current.reserved === expected.reserved
  )
}

function worktreeEffectMatches(
  effect: EffectRow,
  payload: { workspace: string },
  directory: string,
): boolean {
  return effect.kind === "worktree-recovery"
    ? directory === payload.workspace
    : isStartupWorktreeCandidate(payload.workspace, directory)
}

/** Native worktrees at the effect's base commit (clean ones only, for adoption worktrees). */
async function worktreeReconcileCandidates(
  effect: EffectRow,
  payload: { workspace: string; base: string; branchName?: string },
  present: readonly string[],
) {
  const possibleCandidates: string[] = []
  for (const directory of present)
    if (
      existsSync(directory) &&
      (await gitAsync(directory, ["rev-parse", "HEAD"])) === payload.base
    )
      possibleCandidates.push(directory)
  const candidates: string[] = []
  for (const directory of possibleCandidates) {
    if (payload.branchName) {
      const branch = await gitAsync(directory, ["branch", "--show-current"])
      if (
        (branch && branch !== payload.branchName) ||
        (await gitAsync(directory, ["status", "--porcelain", "--untracked-files=all"]))
      )
        continue
    }
    if (
      effect.kind.startsWith("adoption-") &&
      (await gitAsync(directory, ["status", "--porcelain", "--untracked-files=all"]))
    )
      continue
    candidates.push(directory)
  }
  return candidates
}

/** The check receipt a runner subprocess left at the effect's receipt path, when there is one. */
function readCheckReceipt(payload: { receiptPath: string }): RunnerCheckReceipt | undefined {
  return existsSync(payload.receiptPath)
    ? (JSON.parse(readFileSync(payload.receiptPath, "utf8")) as RunnerCheckReceipt)
    : undefined
}
