import { completionDiagnostic } from "./completion-diagnostics.ts"
import {
  checkingInput,
  completionRow,
  rejectCheckingSubmission,
  finishSubmissionChecks,
  type CheckedSubmission,
} from "./task-completion.ts"
import { attemptPhase } from "./task-phase.ts"
import {
  effectSuperseded,
  fallowAcceptance,
  isRecord,
  sameVerificationCheckIdentity,
  errorText,
  sharedReturnBase,
  workspaceBaselinePaths,
  withBaselineAttestation,
} from "./runtime-helpers.ts"
import { lstatSync } from "node:fs"
import { extname, join } from "node:path"
import {
  effectiveVerificationCheck,
  verificationCheckWithDefaults,
  verificationReceiptDeadline,
} from "./verification-timeout.ts"
import type { VerificationDeadline } from "./verification-timeout.ts"
import { LEGACY_FALLOW_CHECK_ID, type TaskProposal } from "../task.ts"
import {
  ArtifactScopeViolation,
  artifactUnchanged,
  changedPaths,
  checkFailureHolds,
  checkResourcesSettled,
  commitArtifact,
  gitAsync,
  reviewedScopeBase,
  runCheck,
  verificationEnvironmentIdentity,
  workingTreeIdentity,
  worktreeDirtyPaths,
  writeCheckReceipt,
} from "./artifacts.ts"
import { VerificationReviewBasisError } from "./verification-review-basis-error.ts"
import type { RunnerCheckReceipt } from "./artifacts.ts"
import { protectedPaths, scopeReportEmpty, type ScopeReport } from "./scope.ts"
import { FALLOW_CHECK_ID } from "./fallow-check.ts"
import type { FallowReviewResult } from "../audit/review.ts"
import type { FallowDisposition } from "../audit/contract.ts"
import { dispositionsAfterRepair } from "../audit/fallow-dispositions.ts"
import { checkSucceeded } from "./checks.ts"
import { planIs } from "./identity-read.ts"
import { isTakeoverAttempt } from "../recovery/detector.ts"
import { needsMechanicalQualityPreparation } from "./quality-failure.ts"
import type { EffectRow } from "./store.ts"

import type { CheckActivities } from "./check-activities.ts"
import type { RuntimeJournal } from "./runtime-journal.ts"
import type { VerificationReview } from "./verification-review.ts"
import type { AttemptRow, PlanRow } from "./store.ts"
import type { VerificationTimeoutDefaults } from "./verification-timeout.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import type { ActiveProfile } from "../projects/profile-store.ts"
import { checkRunProfile, retainedCheckProfile, runnableFix } from "../projects/profile-runtime.ts"
import { profileFixChain } from "./profile-fix.ts"
import { legacyVerificationInputAllowed, verificationInputMatches } from "./verification-input.ts"
import {
  candidateConvergenceBlocked,
  convergenceReason,
  publishCandidate,
  recordCandidateArtifact,
  recoverCandidatePublication,
} from "./candidate-publication.ts"
import { verificationReviewHead } from "./verification-target.ts"
import {
  readCommitHandoff,
  updateCommitHandoff,
  upsertCommitHandoff,
} from "./commit-handoff-store.ts"
import { snapshotBoundSelection } from "./commit-selection.ts"
import { canonicalProjectWorktreePath } from "./workspace-location.ts"
import {
  checkingCommitHandoff,
  verificationWorkspace as resolveVerificationWorkspace,
} from "./verification-workspace.ts"
import {
  prepareCandidateDependencies,
  type RetainedDependencyInstaller,
} from "./retained-verification/isolation.ts"

function candidateCheckNeedsDependencies(
  command: string,
  profile: ReturnType<typeof retainedCheckProfile>,
): boolean {
  if (profile)
    return profile.profile.verify.some((entry) => entry.command.trim() === command.trim())
  return /\b(?:bun|node|npm|pnpm|yarn|deno|vitest|jest|tsx|ts-node)\b/.test(command)
}

/** What `VerificationCandidate` reads from the coordinator and its sibling modules; calls are lazy arrows. */
export type VerificationCandidateDeps = {
  hold: RuntimeJournal["hold"]
  effect: RuntimeJournal["effect"]
  outcome: RuntimeJournal["outcome"]
  uncertain: RuntimeJournal["uncertain"]
  supersedeEffect: RuntimeJournal["supersedeEffect"]
  checkActivity: CheckActivities["checkActivity"]
  startCheckActivity: CheckActivities["startCheckActivity"]
  verificationDeadline: CheckActivities["verificationDeadline"]
  deadlineAwaitingTaskContinuation: CheckActivities["deadlineAwaitingTaskContinuation"]
  verificationTarget: CheckActivities["verificationTarget"]
  runVerificationCheck: CheckActivities["runVerificationCheck"]
  preparationAllowed: (attempt: AttemptRow) => boolean
  retainedRepairGeneration: (planID: string, taskID?: string) => string | undefined
  failAttempt: VerificationReview["failAttempt"]
  startAuditorReport: VerificationReview["startAuditorReport"]
  verificationTimeoutDefaults: VerificationTimeoutDefaults
  activeProfile: () => ActiveProfile | undefined
  retainedDependencyInstaller?: RetainedDependencyInstaller
}

/**
 * The verification candidate and its checks: preparing the candidate, the check effects and
 * receipts, automatic fixes, and accepting a verified attempt. Moved out of `TaskRuntime` without
 * rewriting; the private aliases below keep the member bodies identical to what they were.
 */
export class VerificationCandidate {
  private readonly hold: VerificationCandidateDeps["hold"]
  private readonly effect: VerificationCandidateDeps["effect"]
  private readonly outcome: VerificationCandidateDeps["outcome"]
  private readonly uncertain: VerificationCandidateDeps["uncertain"]
  private readonly supersedeEffect: VerificationCandidateDeps["supersedeEffect"]
  private readonly checkActivity: VerificationCandidateDeps["checkActivity"]
  private readonly startCheckActivity: VerificationCandidateDeps["startCheckActivity"]
  private readonly verificationDeadline: VerificationCandidateDeps["verificationDeadline"]
  private readonly deadlineAwaitingTaskContinuation: VerificationCandidateDeps["deadlineAwaitingTaskContinuation"]
  private readonly verificationTarget: VerificationCandidateDeps["verificationTarget"]
  private readonly runVerificationCheck: VerificationCandidateDeps["runVerificationCheck"]
  private readonly preparationAllowed: VerificationCandidateDeps["preparationAllowed"]
  private readonly retainedRepairGeneration: VerificationCandidateDeps["retainedRepairGeneration"]
  private readonly failAttempt: VerificationCandidateDeps["failAttempt"]
  private readonly startAuditorReport: VerificationCandidateDeps["startAuditorReport"]
  private readonly verificationTimeoutDefaults: VerificationCandidateDeps["verificationTimeoutDefaults"]
  private readonly activeProfile: VerificationCandidateDeps["activeProfile"]
  private readonly retainedDependencyInstaller: RetainedDependencyInstaller | undefined

  constructor(
    private readonly core: RuntimeCore,
    deps: VerificationCandidateDeps,
  ) {
    this.hold = (...args) => deps.hold(...args)
    this.effect = (...args) => deps.effect(...args)
    this.outcome = (...args) => deps.outcome(...args)
    this.uncertain = (...args) => deps.uncertain(...args)
    this.supersedeEffect = (...args) => deps.supersedeEffect(...args)
    this.checkActivity = (...args) => deps.checkActivity(...args)
    this.startCheckActivity = (...args) => deps.startCheckActivity(...args)
    this.verificationDeadline = (...args) => deps.verificationDeadline(...args)
    this.deadlineAwaitingTaskContinuation = (...args) =>
      deps.deadlineAwaitingTaskContinuation(...args)
    this.verificationTarget = (...args) => deps.verificationTarget(...args)
    this.runVerificationCheck = (...args) => deps.runVerificationCheck(...args)
    this.preparationAllowed = (...args) => deps.preparationAllowed(...args)
    this.retainedRepairGeneration = (...args) => deps.retainedRepairGeneration(...args)
    this.failAttempt = (...args) => deps.failAttempt(...args)
    this.startAuditorReport = (...args) => deps.startAuditorReport(...args)
    this.activeProfile = () => deps.activeProfile()
    this.retainedDependencyInstaller = deps.retainedDependencyInstaller
    this.verificationTimeoutDefaults = deps.verificationTimeoutDefaults
  }

  private get store() {
    return this.core.store
  }

  private get directory() {
    return this.core.directory
  }

  // A retry after an actionable failure must execute the failed check again,
  // including when a transient failure leaves the candidate unchanged.
  private completionFailures(attempt: AttemptRow) {
    if (!JSON.parse(attempt.policy).completionFailureLimit) return undefined
    return this.store.read(
      (db) =>
        db
          .query<{ failure_count: number }, [string, string]>(
            "SELECT failure_count FROM runner_task_results WHERE attempt_id=? AND assignment_id=? AND state='checking' LIMIT 1",
          )
          .get(attempt.id, attempt.message_id)?.failure_count,
    )
  }

  private get dataDirectory() {
    return this.core.dataDirectory
  }

  private get owner() {
    return this.core.owner
  }

  private get progress() {
    return this.core.progress
  }

  /** The private checkout used for a commit-bound completion route, if it has been admitted. */
  private commitHandoff(attempt: AttemptRow) {
    return checkingCommitHandoff(this.store, attempt)
  }

  /** Checks and Fallow must use the exact candidate checkout, never the worker's dirty source. */
  verificationWorkspace(attempt: AttemptRow): string {
    return resolveVerificationWorkspace(this.store, attempt)
  }

  /** Admit the selected completion tree and reserve/recover its native verification checkout. */
  private async ensureCommitHandoffWorkspace(
    plan: PlanRow,
    attempt: AttemptRow,
    fence: number,
  ): Promise<boolean> {
    if (JSON.parse(attempt.policy).commitHandoff !== true) return true
    const input = this.store.read((db) => checkingInput(db, attempt) ?? attempt.message_id)
    let handoff = this.store.read((db) =>
      readCommitHandoff(db, {
        attemptID: attempt.id,
        assignmentID: attempt.message_id,
        inputID: input,
      }),
    )
    const row = this.store.read((db) => completionRow(db, attempt, input))
    const routeCurrent = () => {
      try {
        this.store.fenced(this.core.owner, fence, () => undefined)
      } catch {
        return false
      }
      return this.store.read((db) => {
        const live = db
          .query<{ message_id: string }, [string]>(
            "SELECT message_id FROM runner_attempts WHERE id=?",
          )
          .get(attempt.id)
        const current = completionRow(db, attempt, input)
        return Boolean(
          live?.message_id === attempt.message_id &&
          checkingInput(db, attempt) === input &&
          current?.call_id === row?.call_id,
        )
      })
    }
    const newSubmission = Boolean(
      handoff &&
      row?.call_id &&
      handoff.submissionCallID &&
      row.call_id !== handoff.submissionCallID,
    )
    if (!handoff || newSubmission) {
      let authored: Record<string, unknown> = {}
      try {
        const parsed = row?.result ? JSON.parse(row.result) : undefined
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) authored = parsed
      } catch {
        authored = {}
      }
      try {
        const sourceHead = await gitAsync(attempt.workspace, ["rev-parse", "HEAD"])
        const authoredCommitPaths = Array.isArray(authored.commitPaths)
          ? authored.commitPaths.filter((path): path is string => typeof path === "string")
          : undefined
        const authoredLeavePaths = Array.isArray(authored.leaveUncommittedPaths)
          ? authored.leaveUncommittedPaths.filter(
              (path): path is string => typeof path === "string",
            )
          : undefined
        // Files already dirty when this attempt started are attested automatically: they belong
        // to the workspace, not to the worker's handoff. The dirty set is re-read because the
        // branch may have advanced since dispatch.
        const baseline = workspaceBaselinePaths(attempt)
        const selected = await snapshotBoundSelection({
          directory: attempt.workspace,
          attemptBase: attempt.base_commit,
          sharedReturnBase: sharedReturnBase(attempt),
          commitPaths: authoredCommitPaths,
          leaveUncommittedPaths: baseline.length
            ? withBaselineAttestation(
                authoredCommitPaths,
                authoredLeavePaths,
                baseline,
                await worktreeDirtyPaths(attempt.workspace),
              )
            : authoredLeavePaths,
          stagingPolicy: authored.stagingPolicy === "worktree" ? "worktree" : undefined,
          commitMessage:
            typeof authored.commitMessage === "string" ? authored.commitMessage : undefined,
          parent: sourceHead,
        })
        if (!routeCurrent()) return false
        const handoffID = crypto.randomUUID()
        const requested = canonicalProjectWorktreePath(
          this.core.directory,
          `verification-${handoffID}`,
        )
        const retiredWorkspaces = [
          ...(handoff?.retiredWorkspaces ?? []),
          ...(newSubmission && handoff?.checkedWorkspace ? [handoff.checkedWorkspace] : []),
        ]
        // Record the resource reservation before invoking the native API. A crash between
        // admission and acknowledgement therefore leaves a durable path for reconciliation.
        handoff = this.store.fencedAtomic(this.core.owner, fence, (db) =>
          upsertCommitHandoff(db, {
            attemptID: attempt.id,
            assignmentID: attempt.message_id,
            inputID: input,
            sourceHead,
            selectedCommit: selected.commit,
            checkedCommit: null,
            finalCommit: null,
            commitMessage: selected.message ?? null,
            selectedPaths: selected.commitPaths,
            excludedPaths: selected.leaveUncommittedPaths,
            requestedWorkspace: requested,
            checkedWorkspace: null,
            retiredWorkspaces,
            handoffID,
            submissionCallID: row?.call_id ?? null,
            terminalEvent: null,
            terminalFeedback: null,
            terminalScore: null,
          }),
        )
      } catch (error) {
        const message = errorText(error)
        if (!rejectCheckingSubmission(this.core, attempt, fence, message))
          this.hold(plan, message, ["resume", "reconcile", "cancel"])
        return false
      }
    }
    const selectedCommit = handoff.selectedCommit
    const recorded = handoff.checkedWorkspace
    const requested =
      handoff.requestedWorkspace ??
      canonicalProjectWorktreePath(this.core.directory, `verification-${handoff.handoffID}`)
    const nativeLocations = await this.core.host.worktrees()
    const native = (path: string) =>
      nativeLocations.find(
        (candidate) => candidate.replaceAll("\\", "/") === path.replaceAll("\\", "/"),
      )
    if (recorded) {
      if (!native(recorded)) {
        const message = `The recorded candidate verification checkout is no longer a native worktree: ${recorded}`
        if (!rejectCheckingSubmission(this.core, attempt, fence, message))
          this.hold(plan, message, ["resume", "reconcile", "cancel"])
        return false
      }
      try {
        // A prior mechanical autofix may have changed the private checkout. Its native
        // registration and path are authoritative; do not recreate it or require selected HEAD.
        await gitAsync(recorded, ["rev-parse", "--show-toplevel"])
        return routeCurrent()
      } catch (error) {
        const message = `The recorded candidate verification checkout is unavailable: ${errorText(error)}`
        if (!rejectCheckingSubmission(this.core, attempt, fence, message))
          this.hold(plan, message, ["resume", "reconcile", "cancel"])
        return false
      }
    }
    try {
      // A native call may have succeeded before its acknowledgement was lost. Attach only a
      // unique native location at the selected commit; a colliding unrelated worktree is ignored.
      const matching = nativeLocations.filter((candidate) => {
        const normalized = candidate.replaceAll("\\", "/")
        const requestedNormalized = requested.replaceAll("\\", "/")
        return (
          normalized === requestedNormalized || normalized.startsWith(`${requestedNormalized}-`)
        )
      })
      const existing: string[] = []
      for (const candidate of matching) {
        try {
          if ((await gitAsync(candidate, ["rev-parse", "HEAD"])) === selectedCommit)
            existing.push(candidate)
        } catch {
          // A partially-created or unrelated location is not evidence of this candidate.
        }
      }
      if (existing.length > 1)
        throw new Error("Multiple native candidate checkouts match the lost worktree admission")
      const workspace =
        existing[0] ??
        (await this.core.host.worktree({ directory: requested, base: selectedCommit }))
      const acknowledged = await this.core.host.worktrees()
      if (
        !acknowledged.some(
          (candidate) => candidate.replaceAll("\\", "/") === workspace.replaceAll("\\", "/"),
        )
      )
        throw new Error("Native candidate checkout was not registered by the host")
      if ((await gitAsync(workspace, ["rev-parse", "HEAD"])) !== selectedCommit)
        throw new Error("Native candidate checkout did not use the selected commit")
      if (!routeCurrent()) return false
      handoff = this.store.fencedAtomic(this.core.owner, fence, (db) =>
        updateCommitHandoff(
          db,
          { attemptID: attempt.id, assignmentID: attempt.message_id, inputID: input },
          { requestedWorkspace: requested, checkedWorkspace: workspace },
        )!,
      )
    } catch (error) {
      const message = `Unable to reserve the candidate verification checkout: ${errorText(error)}`
      if (!rejectCheckingSubmission(this.core, attempt, fence, message))
        this.hold(plan, message, ["resume", "reconcile", "cancel"])
      return false
    }
    return true
  }

  /**
   * The mechanical fix (format and lint fix over the changed files) is idempotent, so it never
   * blocks: a completed run whose result is the candidate as it is now prepared it; one still
   * running is waited on; anything else, an interrupted run or one whose inputs changed since,
   * is replaced by a run on the current candidate.
   */
  async prepareVerificationCandidate(
    plan: PlanRow,
    attempt: AttemptRow,
    proposal: TaskProposal,
    fence: number,
  ): Promise<"ready" | "prepared" | "pending" | "held"> {
    if (!(await this.ensureCommitHandoffWorkspace(plan, attempt, fence))) return "held"
    const workspace = this.verificationWorkspace(attempt)
    const repairID = this.retainedRepairGeneration(plan.id, attempt.task_id)
    if (await recoverCandidatePublication(this.core, attempt, fence, repairID, workspace))
      return "pending"
    if (candidateConvergenceBlocked(this.core, attempt, repairID)) {
      this.hold(plan, convergenceReason(attempt), ["reconcile", "cancel"])
      return "held"
    }
    if (this.candidateUndecided(plan, attempt, proposal, repairID)) return "ready"
    // A write-scope overlap is a warning only: parallel work stays allowed.
    const warnOverlap = () => {
      if (!this.preparationAllowed(attempt))
        this.store.recordOnce(plan.id, attempt.task_id, "SCOPE_OVERLAP_WARNING", {
          attemptID: attempt.id,
          phase: "mechanical-preparation",
        })
    }
    const recorded = await this.recordedPreparation(plan, attempt, repairID, fence, workspace)
    if (recorded.result) {
      if (recorded.result !== "held") warnOverlap()
      return recorded.result
    }
    const step = await this.preparationStep(attempt, proposal, workspace)
    if (!step) return "ready"
    warnOverlap()
    if (
      this.store.isPlanHomeWorkspace(plan.id, attempt.workspace) &&
      (await changedPaths(attempt.workspace)).length &&
      JSON.parse(attempt.policy).commitHandoff !== true
    ) {
      const reason =
        "Commit task edits before verification; shared checkout has uncommitted changes"
      if (!rejectCheckingSubmission(this.core, attempt, fence, reason)) this.hold(plan, reason)
      return "held"
    }
    const check = verificationCheckWithDefaults(
      { id: "mechanical-preparation", command: step.command },
      this.verificationTimeoutDefaults,
    )
    const scope = this.store.effectiveWriteScope(attempt.task_id)
    const inputFingerprint = await workingTreeIdentity(workspace, attempt.base_commit)
    const previous = recorded.previous
    const payload = {
      workspace,
      baseCommit: attempt.base_commit,
      inputFingerprint,
      scope,
      paths: step.paths,
      formatPaths: step.formatPaths,
      lintPaths: step.lintPaths,
      command: step.command,
      check,
      environmentIdentity: step.environmentIdentity,
      messageID: attempt.message_id,
      ...(repairID ? { repairID } : {}),
      ...(step.profileRevisionID === undefined
        ? {}
        : { profileRevisionID: step.profileRevisionID, fixSteps: step.fixSteps }),
      ...(previous ? { previousEffectID: previous.id } : {}),
      planVersion: plan.version,
      receiptPath: join(
        this.dataDirectory,
        "receipts",
        attempt.id,
        `mechanical-preparation-${inputFingerprint}${previous ? `-${previous.id.slice(0, 16)}` : ""}.json`,
      ),
    }
    const effect = this.effect(
      plan.id,
      attempt.task_id,
      attempt.id,
      "mechanical-fix",
      payload,
      fence,
    )
    this.startCheckActivity({
      id: effect.id,
      identity: { effectID: effect.id, payload: effect.payload },
      metadata: {
        kind: "effect",
        projectDirectory: this.directory,
        planID: plan.id,
        taskID: attempt.task_id,
        attemptID: attempt.id,
        effectID: effect.id,
      },
      run: async (signal) => {
        const privateCandidate = this.commitHandoff(attempt) !== undefined
        let setup: Awaited<ReturnType<typeof prepareCandidateDependencies>> | undefined
        let receipt: RunnerCheckReceipt
        try {
          if (privateCandidate) {
            const candidateArtifact =
              this.commitHandoff(attempt)?.selectedCommit ?? attempt.base_commit
            setup = await prepareCandidateDependencies({
              candidateWorkspace: workspace,
              candidateArtifact,
              profile: retainedCheckProfile(
                this.store.repository,
                this.directory,
                workspace,
                step.profileRevisionID,
              ),
              dependencyInstaller: this.retainedDependencyInstaller,
              signal,
              required: true,
            })
          }
          receipt = await runCheck(workspace, attempt.base_commit, check, payload.receiptPath, {
            signal,
            inputIdentity: inputFingerprint,
            environmentIdentity: step.environmentIdentity,
            ...(setup && Object.keys(setup.environment).length
              ? { environment: setup.environment }
              : {}),
            ...(step.runProfile ? { profile: step.runProfile } : {}),
          })
          await setup?.cleanup()
        } catch (error) {
          try {
            await setup?.cleanup()
          } catch (cleanupError) {
            throw new Error(
              `Candidate dependency cleanup was not proven: ${errorText(cleanupError)}`,
              { cause: error },
            )
          }
          if (signal.aborted) throw error
          receipt = {
            id: check.id,
            command: check.command,
            cwd: workspace,
            artifact: attempt.base_commit,
            inputIdentity: inputFingerprint,
            environmentIdentity: step.environmentIdentity,
            startedAt: Date.now(),
            endedAt: Date.now(),
            exitCode: 1,
            timedOut: false,
            setupFailed: true,
            stdout: "",
            stderr: `Candidate dependency setup failed: ${errorText(error)}`,
          }
        }
        const preparation = {
          inputFingerprint,
          resultingFingerprint: await workingTreeIdentity(workspace, attempt.base_commit),
          paths: step.paths,
          scope,
        }
        const result = { ...receipt, preparation }
        await writeCheckReceipt(payload.receiptPath, result)
        return result
      },
    })
    return "pending"
  }

  /**
   * What earlier mechanical-fix effects of this attempt settle: a run still in flight (wait), or a
   * completed run that produced the current candidate (its outcome). Interrupted runs are
   * superseded so a new run replaces them; `previous` is the newest record, for the new run's identity.
   */
  private async recordedPreparation(
    plan: PlanRow,
    attempt: AttemptRow,
    repairID: string | undefined,
    fence: number,
    workspace: string,
  ): Promise<{ result?: "prepared" | "pending" | "held"; previous?: EffectRow }> {
    const legacyAllowed = legacyVerificationInputAllowed(this.store, attempt)
    const own = this.store.effects(plan.id).filter((effect) => {
      if (effect.attempt_id !== attempt.id || effect.kind !== "mechanical-fix") return false
      try {
        const recorded = JSON.parse(effect.payload)
        return (
          verificationInputMatches(recorded, attempt.message_id, legacyAllowed) &&
          (recorded.repairID ?? undefined) === repairID
        )
      } catch {
        return false
      }
    })
    if (!own.length) return {}
    for (const effect of own) {
      if (effect.state === "completed" || effectSuperseded(effect)) continue
      const activity = this.checkActivity(effect.id, {
        effectID: effect.id,
        payload: effect.payload,
      })
      if (activity?.state === "running" || activity?.state === "completed")
        return { result: "pending" }
    }
    for (const effect of own)
      if (effect.state !== "completed" && !effectSuperseded(effect))
        this.supersedeEffect(
          effect,
          "Mechanical preparation was interrupted; it runs again on the current candidate",
          fence,
        )
    const current = await workingTreeIdentity(workspace, attempt.base_commit)
    const failures = this.completionFailures(attempt)
    const covering = own.findLast((effect) => {
      if (effect.state !== "completed") return false
      const receipt = preparationReceipt(effect)
      return Boolean(
        receipt?.preparation?.resultingFingerprint === current &&
        (checkSucceeded(receipt) ||
          failures === undefined ||
          failures === JSON.parse(effect.payload).completionFailures) &&
        receipt.artifact === attempt.base_commit &&
        receipt.cwd === workspace,
      )
    })
    if (!covering) return { previous: own.at(-1) }
    const receipt = preparationReceipt(covering)!
    if (!checkSucceeded(receipt)) {
      // Hold-classified failures (no usable result came from the check) are the
      // Architect's decision on every route, staged or legacy.
      if (
        checkResourcesSettled(receipt) &&
        !checkFailureHolds(receipt) &&
        rejectCheckingSubmission(
          this.core,
          attempt,
          fence,
          await completionDiagnostic(this.core, attempt, receipt, covering.id),
        )
      )
        return { result: "held" }
      this.hold(
        plan,
        receipt.setupFailed === true
          ? `Mechanical candidate preparation did not run: ${receipt.stderr.trim().split("\n")[0] || "candidate dependency setup failed"}; the original attempt was preserved without a worker repair`
          : `Mechanical candidate preparation failed (${receipt.command}, exit ${receipt.exitCode ?? "unknown"}); the original attempt was preserved without a worker repair`,
        ["reconcile", "resume", "audit", "cancel"],
      )
      return { result: "held" }
    }
    const recorded = JSON.parse(covering.payload) as {
      paths?: string[]
      fixSteps?: { paths: string[] }[]
    }
    if (recorded.fixSteps) {
      // A profile fix may only touch the files it was given.
      const before = new Set(recorded.paths ?? [])
      const given = new Set(recorded.fixSteps.flatMap((step) => step.paths))
      const unexpected = (await changedPaths(workspace, attempt.base_commit)).filter(
        (path) => !before.has(path) && !given.has(path),
      )
      if (unexpected.length) {
        this.hold(
          plan,
          `Mechanical candidate preparation changed files it was not given: ${unexpected.join(", ")}`,
          ["reconcile", "resume", "audit", "cancel"],
        )
        return { result: "held" }
      }
    }
    return { result: "prepared" }
  }

  /**
   * The fix to run on the candidate as it is now: the confirmed profile's proven fix commands, in
   * profile order, each on the changed files its globs select; without a profile, Bun's formatter
   * and lint fix. Undefined when nothing needs preparing.
   */
  private async preparationStep(attempt: AttemptRow, proposal: TaskProposal, workspace: string) {
    const commands = proposal.verification.map((check) => check.command)
    const profile = this.activeProfile()
    if (profile) {
      const runProfile = checkRunProfile(profile)
      const fix = runnableFix(profile)
      if (
        !needsMechanicalQualityPreparation(commands, {
          ...runProfile.commands,
          runnableFix: fix.length,
        })
      )
        return undefined
      const paths = await changedPaths(workspace, attempt.base_commit)
      if (protectedPaths(paths, this.store.effectiveScope(attempt.task_id)).length) return undefined
      const filePaths = regularFiles(workspace, paths)
      const chain = profileFixChain(fix, filePaths)
      if (!chain) return undefined
      return {
        paths,
        formatPaths: filePaths,
        lintPaths: [] as string[],
        command: chain.command,
        environmentIdentity: verificationEnvironmentIdentity(runProfile.identity),
        profileRevisionID: profile.revisionID as number | undefined,
        fixSteps: chain.steps,
        runProfile,
      }
    }
    if (!needsMechanicalQualityPreparation(commands)) return undefined
    const paths = await changedPaths(workspace, attempt.base_commit)
    if (protectedPaths(paths, this.store.effectiveScope(attempt.task_id)).length) return undefined
    const formatPaths: string[] = []
    const lintPaths: string[] = []
    for (const path of regularFiles(workspace, paths)) {
      const extension = extname(path).toLowerCase()
      if (FORMATTER_EXTENSIONS.has(extension)) formatPaths.push(path)
      if (LINT_EXTENSIONS.has(extension)) lintPaths.push(path)
    }
    if (!formatPaths.length && !lintPaths.length) return undefined
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
    const command = [
      ...(formatPaths.length ? [`bun fmt ${formatPaths.map(quote).join(" ")}`] : []),
      ...(lintPaths.length ? [`bun lint --fix ${lintPaths.map(quote).join(" ")}`] : []),
      ...(formatPaths.length && lintPaths.length
        ? [`bun fmt ${formatPaths.map(quote).join(" ")}`]
        : []),
    ].join(" && ")
    return {
      paths,
      formatPaths,
      lintPaths,
      command,
      environmentIdentity: verificationEnvironmentIdentity(),
      profileRevisionID: undefined as number | undefined,
      fixSteps: undefined,
      runProfile: undefined,
    }
  }
  /** True while the attempt is still the one this verification pass was started for. */
  verificationCurrentGuard(plan: PlanRow, attempt: AttemptRow, repairID: string | undefined) {
    return () => {
      const currentPlan = this.store.plan(plan.id)
      const currentAttempt = this.store.attempt(attempt.id)
      const currentNode = this.store.node(plan.id, attempt.task_id)
      return Boolean(
        currentPlan &&
        ["running", "blocked"].includes(currentPlan.state) &&
        currentAttempt?.state === "verifying" &&
        attemptPhase(this.store, currentAttempt) === "checks" &&
        currentAttempt.message_id === attempt.message_id &&
        currentNode?.state === "verifying" &&
        this.retainedRepairGeneration(plan.id, attempt.task_id) === repairID,
      )
    }
  }
  taskVerificationTarget(
    plan: PlanRow,
    attempt: AttemptRow,
    check: TaskProposal["verification"][number],
    artifact: string,
  ) {
    return this.verificationTarget(
      plan,
      "task",
      check,
      artifact,
      attempt.task_id,
      this.store.repository.get(attempt.task_id)?.revision ?? null,
      attempt.id,
    )
  }
  /** A blocked plan whose verification deadline waits on the task's continuation does not verify yet. */
  verificationAwaitsTaskContinuation(plan: PlanRow, attempt: AttemptRow, proposal: TaskProposal) {
    const current = this.store.plan(plan.id)
    return Boolean(
      current?.state === "blocked" &&
      attempt.artifact &&
      proposal.verification.some((check) => {
        const target = this.taskVerificationTarget(current, attempt, check, attempt.artifact!)
        return this.deadlineAwaitingTaskContinuation(
          current,
          target,
          this.verificationDeadline(target),
        )
      }),
    )
  }
  /** Whether a verify effect already ran this exact candidate, so a retained fix may be kept. */
  candidateAlreadyChecked(
    plan: PlanRow,
    attempt: AttemptRow,
    proposal: TaskProposal,
    head: string,
    repairID: string | undefined,
  ) {
    const workspace = this.verificationWorkspace(attempt)
    return this.store.effects(plan.id).some((effect) => {
      if (
        effect.attempt_id !== attempt.id ||
        effect.state !== "completed" ||
        !effect.kind.startsWith("verify:")
      )
        return false
      const payload = JSON.parse(effect.payload)
      const recordedCheck =
        isRecord(payload) && payload.authoredCheck !== undefined
          ? payload.authoredCheck
          : isRecord(payload)
            ? payload.check
            : undefined
      return (
        payload.artifact === head &&
        payload.workspace === workspace &&
        proposal.verification.some((check) =>
          sameVerificationCheckIdentity(check, recordedCheck),
        ) &&
        (payload.repairID ?? undefined) === repairID
      )
    })
  }
  /**
   * Whether the attempt's recorded artifact has checks that this input started and no decision has
   * ended. It stays the candidate until then: what a check writes is captured after its result is
   * decided, never in place of it. A Reconcile after a hold captures the workspace again.
   */
  private candidateUndecided(
    plan: PlanRow,
    attempt: AttemptRow,
    proposal: TaskProposal,
    repairID: string | undefined,
  ): boolean {
    if (!attempt.artifact) return false
    const workspace = this.verificationWorkspace(attempt)
    const legacyAllowed = Number(legacyVerificationInputAllowed(this.store, attempt))
    // The newest run of each declared check on this candidate.
    const checks = this.store.read((db) => {
      const newest = db.query<{ state: string; receipt: string | null }, (string | number)[]>(
        `SELECT state,receipt FROM runner_effects WHERE plan_id=? AND attempt_id=? AND kind=?
           AND json_extract(payload,'$.artifact')=? AND json_extract(payload,'$.workspace')=?
           AND (json_extract(payload,'$.messageID')=? OR
             (json_extract(payload,'$.messageID') IS NULL AND ?=1))
           AND coalesce(json_extract(payload,'$.repairID'),'')=? ORDER BY rowid DESC LIMIT 1`,
      )
      return proposal.verification.flatMap(
        (check) =>
          newest.get(
            plan.id,
            attempt.id,
            `verify:${check.id}`,
            attempt.artifact!,
            workspace,
            attempt.message_id,
            legacyAllowed,
            repairID ?? "",
          ) ?? [],
      )
    })
    if (!checks.length) return false
    const failures = checks.flatMap(({ state, receipt }) => {
      if (state !== "completed" || !receipt) return []
      const { check } = JSON.parse(receipt) as { check: RunnerCheckReceipt }
      return checkSucceeded(check) ? [] : [check]
    })
    // A failure that does not hold is always decided on this candidate.
    if (failures.length && !failures.some(checkFailureHolds)) return true
    const newest = this.store.read((db) =>
      db
        .query<{ result: number | null; reconcile: number | null }, string[]>(
          `SELECT
             (SELECT id FROM runner_transitions WHERE ${planIs(db, "runner_transitions")} AND task_id=?
                AND event='EFFECT_COMPLETED' AND json_extract(payload,'$.kind') LIKE 'verify:%'
                ORDER BY id DESC LIMIT 1) AS result,
             (SELECT id FROM runner_transitions WHERE ${planIs(db, "runner_transitions")} AND task_id IS NULL
                AND event='RECONCILE_REQUESTED' ORDER BY id DESC LIMIT 1) AS reconcile`,
        )
        .get(plan.id, attempt.task_id, plan.id),
    )
    return !(newest?.result && newest.reconcile && newest.reconcile > newest.result)
  }
  /** The recorded artifact as `commitArtifact` describes it, whatever the workspace holds now. */
  private async recordedCandidate(plan: PlanRow, attempt: AttemptRow) {
    const commit = attempt.artifact!
    const workspace = this.verificationWorkspace(attempt)
    const reviewedHead = await verificationReviewHead(this.core, plan.id, attempt)
    const scopeBase = await reviewedScopeBase(workspace, attempt.base_commit, commit, reviewedHead)
    const changed = await gitAsync(workspace, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      scopeBase,
      commit,
    ])
    const paths = changed.split("\0").filter(Boolean)
    const violations = protectedPaths(paths, this.store.effectiveScope(attempt.task_id))
    if (violations.length) throw new ArtifactScopeViolation(violations)
    return { commit, identity: commit, scopeBase, paths }
  }
  /** Commits the attempt's workspace as the candidate artifact; undefined when verification must stop. */
  async commitVerificationCandidate(
    plan: PlanRow,
    attempt: AttemptRow,
    proposal: TaskProposal,
    preparation: "ready" | "prepared",
    repairID: string | undefined,
    fence: number,
    verificationCurrent: () => boolean,
  ): Promise<Awaited<ReturnType<typeof commitArtifact>> | undefined> {
    try {
      const handoff = this.commitHandoff(attempt)
      if (handoff) {
        const workspace = this.verificationWorkspace(attempt)
        const reviewedHead = await verificationReviewHead(this.core, plan.id, attempt)
        const previousHead = await gitAsync(workspace, ["rev-parse", "HEAD"])
        const artifact = await commitArtifact(
          workspace,
          attempt.base_commit,
          this.store.effectiveScope(attempt.task_id),
          true,
          reviewedHead,
          "chore(lazers): prepare task candidate",
        )
        if (!verificationCurrent()) return undefined
        if (artifact.commit !== previousHead && verificationCurrent())
          await publishCandidate(
            this.core,
            attempt,
            artifact,
            previousHead,
            fence,
            false,
            repairID,
            workspace,
          )
        return verificationCurrent() ? artifact : undefined
      }
      if (this.candidateUndecided(plan, attempt, proposal, repairID)) {
        const recorded = await this.recordedCandidate(plan, attempt)
        return verificationCurrent() ? recorded : undefined
      }
      const workspace = this.verificationWorkspace(attempt)
      const head = await gitAsync(workspace, ["rev-parse", "HEAD"])
      const isHome = this.store.isPlanHomeWorkspace(plan.id, workspace)
      const checkedCandidate = this.candidateAlreadyChecked(plan, attempt, proposal, head, repairID)
      const retainFixes =
        (preparation === "prepared" || checkedCandidate) && this.preparationAllowed(attempt)
      const reviewedHead = await verificationReviewHead(this.core, plan.id, attempt)
      const artifact = await commitArtifact(
        workspace,
        attempt.base_commit,
        this.store.effectiveScope(attempt.task_id),
        !isHome || retainFixes,
        reviewedHead,
      )
      if (!verificationCurrent()) return undefined
      // Publish the private snapshot before starting checks. Recreating
      // commit-tree on each tick changes its identity
      // and can strand an otherwise valid receipt (or supersede worker edits).
      if ((!isHome || retainFixes) && artifact.commit !== head && verificationCurrent())
        await publishCandidate(
          this.core,
          attempt,
          artifact,
          head,
          fence,
          false,
          repairID,
          workspace,
        )
      return artifact
    } catch (error) {
      if (!verificationCurrent()) return undefined
      if (error instanceof VerificationReviewBasisError || error instanceof ArtifactScopeViolation)
        throw error
      try {
        this.progress.recordAttemptOutcome(attempt.id, "artifact-error", errorText(error))
      } catch {
        // The task state machine remains authoritative if annotation storage is unavailable.
      }
      if (!rejectCheckingSubmission(this.core, attempt, fence, errorText(error)))
        this.failAttempt(plan, attempt, errorText(error))
      return undefined
    }
  }
  /** Records the candidate artifact on the attempt and its task node. */
  recordAttemptArtifact(_plan: PlanRow, attempt: AttemptRow, commit: string, fence: number) {
    recordCandidateArtifact(this.core, attempt, commit, fence)
  }
  /** The newest non-superseded verify effect that covers this exact candidate and check. */
  knownVerifyEffect(
    plan: PlanRow,
    attempt: AttemptRow,
    check: TaskProposal["verification"][number],
    artifact: { commit: string; identity: string },
    effectiveCheck: TaskProposal["verification"][number],
    repairID: string | undefined,
    verificationEpoch: number,
  ) {
    const legacyAllowed = legacyVerificationInputAllowed(this.store, attempt)
    const workspace = this.verificationWorkspace(attempt)
    const feedback =
      Boolean(JSON.parse(attempt.policy).inlineChecks) ||
      this.store.hasActivity(plan.id, attempt.task_id, {
        events: ["ATTEMPT_RESUMED"],
        payload: { kind: "check-feedback", attemptID: attempt.id, messageID: attempt.message_id },
      })
    const failures = this.completionFailures(attempt)
    const profile = feedback ? this.activeProfile() : undefined
    const environment = feedback
      ? verificationEnvironmentIdentity(profile ? checkRunProfile(profile).identity : undefined)
      : undefined
    return this.store
      .effects(plan.id)
      .toReversed()
      .find((e) => {
        if (e.attempt_id !== attempt.id || e.kind !== `verify:${check.id}`) return false
        if (effectSuperseded(e)) return false
        const payload = JSON.parse(e.payload) as {
          artifact?: unknown
          identity?: unknown
          workspace?: unknown
          repairID?: unknown
          verificationEpoch?: number
          check?: unknown
          authoredCheck?: unknown
          completionFailures?: number
          messageID?: unknown
        }
        // A resume replaces interrupted checks. Preserve completed checks
        // for the same candidate, attempt, command, and repair generation.
        const passed =
          e.state === "completed" && e.receipt
            ? (JSON.parse(e.receipt) as { check?: RunnerCheckReceipt }).check
            : undefined
        return (
          (failures === undefined ||
            payload.completionFailures === failures ||
            (passed && checkSucceeded(passed))) &&
          payload.artifact === artifact.commit &&
          payload.identity === artifact.identity &&
          payload.workspace === workspace &&
          (verificationInputMatches(payload, attempt.message_id, legacyAllowed) ||
            (feedback &&
              passed &&
              checkSucceeded(passed) &&
              passed.environmentIdentity === environment)) &&
          (payload.repairID ?? undefined) === repairID &&
          ((payload.verificationEpoch ?? 0) === verificationEpoch ||
            (passed && checkSucceeded(passed))) &&
          sameVerificationCheckIdentity(payload.check, effectiveCheck)
        )
      })
  }
  /** Whether an unfinished verify effect's check is still running or about to report. */
  verifyEffectInFlight(known: EffectRow) {
    const activity = this.checkActivity(known.id, { effectID: known.id, payload: known.payload })
    return activity?.state === "running" || activity?.state === "completed"
  }
  /** Journals the verify effect and starts its check; the receipt arrives on a later tick. */
  startVerifyEffect(
    plan: PlanRow,
    attempt: AttemptRow,
    check: TaskProposal["verification"][number],
    effectiveCheck: TaskProposal["verification"][number],
    deadline: VerificationDeadline,
    artifact: { commit: string; identity: string },
    known: EffectRow | undefined,
    repairID: string | undefined,
    verificationEpoch: number,
    fence: number,
  ) {
    // A run again never overwrites the receipt an earlier run left.
    const earlierRuns = this.store
      .effects(plan.id)
      .filter((e) => e.attempt_id === attempt.id && e.kind === `verify:${check.id}`).length
    const receiptPath = join(
      this.dataDirectory,
      "receipts",
      attempt.id,
      `${check.id}-${artifact.commit}${repairID ? `-${repairID}` : ""}${verificationEpoch ? `-resume-${verificationEpoch}` : ""}${known ? `-${known.id}` : earlierRuns ? `-run${earlierRuns}` : ""}.json`,
    )
    // A confirmed profile is pinned into the effect, so a later revision never disturbs the run.
    const profileRevisionID = this.activeProfile()?.revisionID
    const failures = this.completionFailures(attempt)
    const effect = this.effect(
      plan.id,
      attempt.task_id,
      attempt.id,
      `verify:${check.id}`,
      {
        check: effectiveCheck,
        authoredCheck: check,
        ...(failures === undefined ? {} : { completionFailures: failures }),
        verificationDeadline: verificationReceiptDeadline(deadline),
        workspace: this.verificationWorkspace(attempt),
        messageID: attempt.message_id,
        artifact: artifact.commit,
        identity: artifact.identity,
        receiptPath,
        ...(known ? { previousCheckID: known.id } : {}),
        ...(verificationEpoch ? { verificationEpoch } : {}),
        ...(repairID ? { repairID } : {}),
        ...(profileRevisionID === undefined ? {} : { profileRevisionID }),
      },
      fence,
    )
    try {
      const activityIdentity = { effectID: effect.id, payload: effect.payload }
      this.startCheckActivity({
        id: effect.id,
        identity: activityIdentity,
        metadata: {
          kind: "effect",
          projectDirectory: this.directory,
          planID: plan.id,
          effectID: effect.id,
          taskID: attempt.task_id,
          attemptID: attempt.id,
          receiptPath,
        },
        run: async (signal) => {
          let workspace = attempt.workspace
          let profile: ReturnType<typeof retainedCheckProfile> | undefined
          let setup: Awaited<ReturnType<typeof prepareCandidateDependencies>> | undefined
          const startedAt = Date.now()
          try {
            workspace = this.verificationWorkspace(attempt)
            if (!this.commitHandoff(attempt))
              return this.runVerificationCheck(
                workspace,
                artifact.commit,
                check,
                deadline,
                receiptPath,
                {
                  signal,
                  ...(profileRevisionID === undefined ? {} : { profileRevisionID }),
                },
              )
            // Profile resolution is part of candidate setup. Keep it inside the guarded
            // activity so a stale/missing revision produces a durable failed receipt instead of
            // leaving the verify effect uncertain forever with no receipt on disk.
            profile = retainedCheckProfile(
              this.store.repository,
              this.directory,
              workspace,
              profileRevisionID,
            )
            setup = await prepareCandidateDependencies({
              candidateWorkspace: workspace,
              candidateArtifact: artifact.commit,
              profile,
              dependencyInstaller: this.retainedDependencyInstaller,
              signal,
              required: candidateCheckNeedsDependencies(check.command, profile),
            })
            const receipt = await this.runVerificationCheck(
              workspace,
              artifact.commit,
              check,
              deadline,
              receiptPath,
              {
                signal,
                ...(Object.keys(setup.environment).length
                  ? { environment: setup.environment }
                  : {}),
                ...(profileRevisionID === undefined ? {} : { profileRevisionID }),
              },
            )
            await writeCheckReceipt(receiptPath, receipt)
            await setup.cleanup()
            return receipt
          } catch (error) {
            try {
              await setup?.cleanup()
            } catch (cleanupError) {
              if (!signal.aborted)
                throw new Error(
                  `Candidate dependency cleanup was not proven: ${errorText(cleanupError)}`,
                  { cause: error },
                )
            }
            if (signal.aborted) throw error
            const receipt: RunnerCheckReceipt = {
              id: check.id,
              command: check.command,
              cwd: workspace,
              artifact: artifact.commit,
              inputIdentity: artifact.identity,
              environmentIdentity: verificationEnvironmentIdentity(),
              startedAt,
              endedAt: Date.now(),
              exitCode: 1,
              timedOut: false,
              setupFailed: true,
              stdout: "",
              stderr: `Candidate dependency setup failed: ${errorText(error)}`,
            }
            await writeCheckReceipt(receiptPath, receipt)
            return receipt
          }
        },
      })
    } catch (error) {
      try {
        this.progress.recordVerificationError(attempt.id, effect.id, check.id, error)
      } catch {
        // The runner effect remains authoritative if annotation storage fails.
      }
      this.uncertain(effect, error, fence)
    }
  }
  /**
   * Walks the authored checks in order. Returns every check's receipt once they all completed;
   * undefined when a check was started, is still running, or the plan was held or stopped.
   */
  async collectCheckReceipts(
    plan: PlanRow,
    attempt: AttemptRow,
    proposal: TaskProposal,
    artifact: { commit: string; identity: string },
    repairID: string | undefined,
    fence: number,
  ): Promise<RunnerCheckReceipt[] | undefined> {
    const verificationEpoch =
      this.store.latestTransition<{ verificationEpoch: number }>(
        plan.id,
        attempt.task_id,
        "VERIFICATION_RESUMED",
      )?.verificationEpoch ?? 0
    const receipts: RunnerCheckReceipt[] = []
    for (const check of proposal.verification) {
      if (!["running", "blocked"].includes(this.store.plan(plan.id)!.state)) return undefined
      const deadline = this.verificationDeadline(
        this.taskVerificationTarget(plan, attempt, check, artifact.commit),
      )
      const effectiveCheck = effectiveVerificationCheck(check, deadline)
      const known = this.knownVerifyEffect(
        plan,
        attempt,
        check,
        artifact,
        effectiveCheck,
        repairID,
        verificationEpoch,
      )
      if (
        !known &&
        this.store.plan(plan.id)?.state === "blocked" &&
        this.deadlineAwaitingTaskContinuation(
          plan,
          this.taskVerificationTarget(plan, attempt, check, artifact.commit),
          deadline,
        )
      )
        return undefined
      if (known && known.state !== "completed") {
        if (this.verifyEffectInFlight(known)) return undefined
        // A check reads the candidate: an interrupted or uncertain run is simply run again.
        this.supersedeEffect(known, `Verification ${check.id} runs again`, fence)
      }
      if (known?.state === "completed") {
        const receipt: RunnerCheckReceipt = JSON.parse(known.receipt!).check
        receipts.push(receipt)
        if (!checkSucceeded(receipt)) return receipts
        continue
      }
      this.startVerifyEffect(
        plan,
        attempt,
        check,
        effectiveCheck,
        deadline,
        artifact,
        known,
        repairID,
        verificationEpoch,
        fence,
      )
      return undefined
    }
    return receipts
  }
  /**
   * Folds automatic fixes the checks made into the delivered artifact. Returns the artifact to
   * accept, or undefined when verification must stop (held, superseded, or re-run on the new commit).
   */
  async captureAutomaticFixes(
    plan: PlanRow,
    attempt: AttemptRow,
    artifact: Awaited<ReturnType<typeof commitArtifact>>,
    fence: number,
    verificationCurrent: () => boolean,
  ): Promise<Awaited<ReturnType<typeof commitArtifact>> | undefined> {
    try {
      const workspace = this.verificationWorkspace(attempt)
      // Capture automatic fixes in the delivered source; cleanliness is not a pass/fail condition.
      if (await artifactUnchanged(workspace, artifact.commit)) return artifact
      const previousHead = await gitAsync(workspace, ["rev-parse", "HEAD"])
      const reviewedHead = await verificationReviewHead(this.core, plan.id, attempt)
      const updated = await commitArtifact(
        workspace,
        attempt.base_commit,
        this.store.effectiveScope(attempt.task_id),
        true,
        reviewedHead,
      )
      if (!verificationCurrent()) return undefined
      await publishCandidate(
        this.core,
        attempt,
        updated,
        previousHead,
        fence,
        true,
        this.retainedRepairGeneration(plan.id, attempt.task_id),
        workspace,
      )
      // Anything but the commit its checks passed on is checked first.
      return updated.commit !== artifact.commit ? undefined : updated
    } catch (error) {
      if (error instanceof VerificationReviewBasisError) throw error
      this.hold(plan, errorText(error))
      return undefined
    }
  }
  /**
   * For a failed pass, before its attempt is ended: commits what its workspace holds, so the repair
   * starts from fixes and files added while it was checked. Undefined when that is nothing new, the
   * workspace continues in place (a takeover) or it cannot be captured; the failure stands anyway.
   */
  async captureFailedWorkspace(
    plan: PlanRow,
    attempt: AttemptRow,
    artifact: { commit: string },
  ): Promise<string | undefined> {
    if (this.commitHandoff(attempt)) return undefined
    const isHome = this.store.isPlanHomeWorkspace(plan.id, attempt.workspace)
    if (isTakeoverAttempt(attempt.policy) || (isHome && !this.preparationAllowed(attempt)))
      return undefined
    try {
      const head = await gitAsync(attempt.workspace, ["rev-parse", "HEAD"])
      const { commit } = await commitArtifact(
        attempt.workspace,
        attempt.base_commit,
        this.store.effectiveScope(attempt.task_id),
        true,
        await verificationReviewHead(this.core, plan.id, attempt),
      )
      if (commit !== head) await gitAsync(attempt.workspace, ["update-ref", "HEAD", commit, head])
      return commit === artifact.commit ? undefined : commit
    } catch (error) {
      if (error instanceof VerificationReviewBasisError) throw error
      // The files stay in the workspace; the attempt says why the repair does not start from them.
      try {
        this.progress.recordAttemptOutcome(attempt.id, "artifact-error", errorText(error))
      } catch {
        // The task state machine remains authoritative if annotation storage is unavailable.
      }
      return undefined
    }
  }
  acceptVerifiedAttempt(
    plan: PlanRow,
    attempt: AttemptRow,
    artifact: Awaited<ReturnType<typeof commitArtifact>>,
    receipts: RunnerCheckReceipt[],
    review: FallowReviewResult | undefined,
    repairID: string | undefined,
    fence: number,
    verificationCurrent: () => boolean,
    scope: ScopeReport,
  ) {
    const checked = {
      artifact,
      outcome: {
        status: "task-accepted",
        taskID: attempt.task_id,
        attemptID: attempt.id,
        artifact: artifact.commit,
        evidence: receipts.map((r) => r.id),
        ...fallowAcceptance(review, this.fallowDispositions(attempt, review)),
        ...(scopeReportEmpty(scope) ? {} : { scope }),
      },
    }
    this.publishVerifiedAttempt(plan, attempt, checked, repairID, fence, verificationCurrent)
  }

  publishSettledSubmission(
    plan: PlanRow,
    attempt: AttemptRow,
    checked: CheckedSubmission,
    fence: number,
  ) {
    const repairID = this.retainedRepairGeneration(plan.id, attempt.task_id)
    const current = this.verificationCurrentGuard(plan, attempt, repairID)
    if (!current()) throw new Error("The assignment changed before its checked result settled")
    this.publishVerifiedAttempt(plan, attempt, checked, repairID, fence, current)
  }

  private publishVerifiedAttempt(
    plan: PlanRow,
    attempt: AttemptRow,
    checked: CheckedSubmission,
    repairID: string | undefined,
    fence: number,
    verificationCurrent: () => boolean,
  ) {
    const accepted = this.store.fencedAtomic(this.owner, fence, (db) => {
      if (!verificationCurrent()) return false
      if (finishSubmissionChecks(this.store, db, attempt, checked)) return false
      db.query(
        "UPDATE runner_attempts SET state=lz_runner_transition('attempt',state,'accepted') WHERE id=?",
      ).run(attempt.id)
      this.store.move(plan.id, attempt.task_id, "ACCEPT")
      this.store.record(plan.id, attempt.task_id, "ARTIFACT_ACCEPTED", {
        ...checked.artifact,
        ...(repairID ? { sourceGeneration: repairID } : {}),
      })
      this.outcome(plan.id, checked.outcome, true)
      return true
    })
    if (!accepted) return
    this.startAuditorReport(attempt, "follow-up")
    try {
      this.progress.recordAttemptOutcome(attempt.id, "accepted")
    } catch {
      // Progress facts never grant or revoke acceptance.
    }
  }
  /**
   * After the one repair: what became of each finding the first audit reported, read from the
   * audit that just ran. Absent on a first attempt, or when either audit was unavailable.
   */
  fallowDispositions(
    attempt: AttemptRow,
    review: FallowReviewResult | undefined,
  ): FallowDisposition[] | undefined {
    if (!review?.package) return undefined
    const feedback =
      this.store.hasActivity(attempt.plan_id, attempt.task_id, {
        events: ["INLINE_AUDIT_FEEDBACK"],
        payload: { attemptID: attempt.id },
      }) ||
      this.store.hasActivity(attempt.plan_id, attempt.task_id, {
        events: ["ATTEMPT_RESUMED"],
        payload: { attemptID: attempt.id, kind: "check-feedback", source: "audit" },
      })
    const previous = feedback
      ? attempt
      : JSON.parse(attempt.policy).repairAttempt
        ? this.store
            .attempts(attempt.plan_id)
            .filter((a) => a.task_id === attempt.task_id && a.number < attempt.number)
            .at(-1)
        : undefined
    if (!previous) return undefined
    const first = this.store.read((db) =>
      db
        .query<{ body: string }, [string, string, string]>(
          `SELECT body FROM runner_evidence WHERE attempt_id=? AND kind='verification'
       AND json_extract(body,'$.id') IN (?,?) ORDER BY rowid ${feedback ? "ASC" : "DESC"} LIMIT 1`,
        )
        .get(previous.id, FALLOW_CHECK_ID, LEGACY_FALLOW_CHECK_ID),
    )
    const before = first
      ? (JSON.parse(first.body) as RunnerCheckReceipt).fallow?.package
      : undefined
    return before ? dispositionsAfterRepair(before, review.package) : undefined
  }
}

const FORMATTER_EXTENSIONS = new Set([
  ".css",
  ".htm",
  ".html",
  ".js",
  ".jsx",
  ".json",
  ".json5",
  ".jsonc",
  ".md",
  ".mdx",
  ".mjs",
  ".mts",
  ".ts",
  ".tsx",
  ".yaml",
  ".yml",
])
const LINT_EXTENSIONS = new Set([".cjs", ".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx", ".cts"])

/** The changed paths that are regular files in the workspace (no symlinks, no deletions). */
function regularFiles(workspace: string, paths: string[]): string[] {
  return paths.filter((path) => {
    try {
      const info = lstatSync(join(workspace, path))
      return info.isFile() && !info.isSymbolicLink()
    } catch {
      return false
    }
  })
}

/** A mechanical-fix effect's check receipt, or undefined when it has none. */
function preparationReceipt(effect: EffectRow): RunnerCheckReceipt | undefined {
  try {
    return (JSON.parse(effect.receipt ?? "{}") as { check?: RunnerCheckReceipt }).check
  } catch {
    return undefined
  }
}
