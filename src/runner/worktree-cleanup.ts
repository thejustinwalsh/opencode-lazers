import type { RuntimeJournal } from "./runtime-journal.ts"
import type { Database } from "bun:sqlite"
import { existsSync, lstatSync } from "node:fs"
import { resolve } from "node:path"
import { fingerprint } from "../identity.ts"
import { CodeReviewIntegrationTargetStore } from "../code-review/integrations/target-store.ts"
import { cleanupRevisionStamp } from "../observability/cleanup-revision.ts"
import { gitAsync, registeredWorktreePaths } from "./artifacts.ts"
import { planIs } from "./identity-read.ts"
import type { WorktreeLocationRetirement } from "./host.ts"
import { PlanInput } from "./schema.ts"
import type { TaskProposal } from "../task.ts"
import { containmentReason, headContained, proofForArtifact } from "./integration-proof.ts"
import type { PlanRow, AttemptRow, EffectRow } from "./store.ts"
import {
  appendEffectObservation,
  appendRunnerEffectReceipt,
  CLEANUP_OBSERVATION_SCHEMA,
} from "./store.ts"

import type { TaskRuntime } from "./runtime.ts"
import {
  checkSettlementProblem,
  errorText,
  isRecord,
  isCommitID,
  WORKTREE_CLEANUP_FALLBACK_MS,
  WORKTREE_CLEANUP_LIVE_RETRY_MS,
} from "./runtime-helpers.ts"
import type { AdoptionExecution } from "./adoption-execution.ts"
import type { CheckActivities } from "./check-activities.ts"
import { assertHeldAdoptionHeadContained } from "./cleanup/adoption-target.ts"
import { assertAdoptionOperationsSettled } from "./cleanup/adoption-settlement.ts"
import {
  cleanupAttemptWorkerOwnership,
  cleanupWorkerActivityBlockers,
} from "./cleanup/worker-ownership.ts"
import { assertGraphWorkspaceQuiescent } from "./cleanup/graph-workspace.ts"
import {
  CleanupFactsCache,
  currentWorktreeCleanupRetryFacts,
  type CleanupGraphCheckActivityRef,
  type CleanupFacts,
  WORKTREE_CREATION_KINDS,
} from "./cleanup/facts.ts"
import { IntegrationReviewStore } from "./integration-review/store.ts"
import { retainIntegrationReviewHead } from "./integration/source-retention.ts"
import { reviewSessionUnsettled } from "./integration-review/execution.ts"

/** A cleanup blocker that the host can observe directly, so a short poll re-checks it. */
/** What one owned worktree's removal carries between its steps and into its failure record. */
type WorktreeCleanupRun = {
  plan: PlanRow
  fence: number
  mode: "integration" | "cancellation"
  workspace: string
  effect: EffectRow
  previous: EffectRow | undefined
  cleanupCurrent: () => boolean
  removalStarted: boolean
  retryFacts: string | undefined
  source: EffectRow | undefined
  facts: CleanupFacts
  /** The durable ref that keeps a review worktree's unlanded head after removal. */
  retainedHead?: { head: string; ref: string }
}

type RecordedTargetPayload = { targetID: string; branch: string; head: string }

function integrationTargetPayload(
  store: TaskRuntime["store"],
  planID: string,
): RecordedTargetPayload | undefined {
  const row = store.read((db) =>
    db
      .query<{ payload: string }, [string]>(
        `SELECT payload FROM runner_transitions
         WHERE ${planIs(db, "runner_transitions")} AND task_id IS NULL AND event='INTEGRATION_RECORDED'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(planID),
  )
  if (!row) return undefined
  let payload: unknown
  try {
    payload = JSON.parse(row.payload)
  } catch {
    throw new Error("Integration target receipt is malformed; preserve the worktree")
  }
  if (!isRecord(payload) || payload.targetID === undefined) return undefined
  if (
    typeof payload.targetID !== "string" ||
    typeof payload.branch !== "string" ||
    !isCommitID(payload.head)
  )
    throw new Error("Integration target receipt is incomplete; preserve the worktree")
  return { targetID: payload.targetID, branch: payload.branch, head: payload.head }
}

function resolveRecordedTarget(
  repository: TaskRuntime["store"]["repository"],
  projectID: string,
  payload: RecordedTargetPayload,
): { branch: string; head: string } {
  const target = new CodeReviewIntegrationTargetStore(repository).target(payload.targetID)
  if (!target || target.target.projectID !== projectID || target.target.branch !== payload.branch)
    throw new Error("Recorded integration target is unavailable or foreign; preserve the worktree")
  return { branch: target.target.branch, head: payload.head }
}

class LiveActivityBlockedError extends Error {}
class SupersededReviewActivityBlockedError extends LiveActivityBlockedError {
  constructor(reviewID: string) {
    super(
      `Superseded review ${reviewID} is intentionally preserved while Auditor activity remains unsettled; worktree cleanup is pending`,
    )
  }
}

export class WorktreeCleanup {
  private readonly cleanupFactsCache: CleanupFactsCache

  constructor(
    private readonly runtime: {
      adoptionCheckReceiptMatches: AdoptionExecution["adoptionCheckReceiptMatches"]
      adoptionCheckInputMatches: AdoptionExecution["adoptionCheckInputMatches"]
      backgroundBlockReason: TaskRuntime["backgroundBlockReason"]
      checkEffectActivity: CheckActivities["checkEffectActivity"]
      checkEffectActivityIdentity: CheckActivities["checkEffectActivityIdentity"]
      checkActivity: CheckActivities["checkActivity"]
      directory: TaskRuntime["directory"]
      effect: RuntimeJournal["effect"]
      host: TaskRuntime["host"]
      now: TaskRuntime["now"]
      outcome: RuntimeJournal["outcome"]
      owner: TaskRuntime["owner"]
      progress: TaskRuntime["progress"]
      projectID: TaskRuntime["projectID"]
      store: TaskRuntime["store"]
      timed<T>(name: string, run: () => Promise<T>): Promise<T>
    },
  ) {
    this.cleanupFactsCache = new CleanupFactsCache(runtime.directory, runtime.projectID)
  }

  cleanupFacts(planID: string): CleanupFacts {
    const facts = this.runtime.store.read((db) => this.cleanupFactsCache.read(db, planID))
    return {
      ...facts,
      retries: facts.retries.map((retry) => ({
        ...retry,
        ...(retry.retryFacts !== undefined
          ? {
              retryFacts: this.activityAwareRetryFacts(
                retry.retryFacts,
                retry.graphCheckActivityRefs,
              ),
            }
          : {}),
      })),
    }
  }

  dispose() {
    this.cleanupFactsCache.clear()
  }

  private async assertAdoptionWorkspaceQuiescent(
    plan: PlanRow,
    effect: EffectRow,
    workspace: string,
    allowCancelled = false,
  ): Promise<void> {
    const payload = JSON.parse(effect.payload) as {
      adoptionID?: unknown
      workspace?: unknown
      base?: unknown
    }
    if (typeof payload.adoptionID !== "string")
      throw new Error("Adoption worktree ownership is missing; preserve the workspace")
    const adoption = this.runtime.store.adoption(payload.adoptionID)
    const phase = effect.kind === "adoption-task-worktree" ? "task" : "combined"
    const expectedWorkspace =
      phase === "task" ? adoption?.task_workspace : adoption?.combined_workspace
    const artifact = phase === "task" ? adoption?.descendant_commit : adoption?.combined_artifact
    const currentPlan = this.runtime.store.plan(plan.id)
    const heldAfterLanding =
      adoption?.state === "held" &&
      !allowCancelled &&
      ["cleaning", "cleanup-blocked", "integrated"].includes(currentPlan?.state ?? "")
    if (
      !adoption ||
      adoption.plan_id !== plan.id ||
      (adoption.state !== "accepted" &&
        !(allowCancelled && adoption.state === "cancelled") &&
        !heldAfterLanding) ||
      expectedWorkspace !== workspace ||
      artifact !== payload.base ||
      payload.workspace !== workspace
    )
      throw new Error("Adoption worktree is not owned by an eligible adoption; preserve it")
    const phases: readonly ("task" | "combined")[] =
      adoption.task_workspace === adoption.combined_workspace
        ? (["task", "combined"] as const)
        : [phase]
    const task = this.runtime.store.repository.get(adoption.task_id)
    const checksByPhase = new Map<
      "task" | "combined",
      { artifact: string; checks: NonNullable<TaskProposal["verification"]> }
    >()
    for (const checkPhase of phases) {
      const checks =
        checkPhase === "task"
          ? task?.proposal.verification
          : PlanInput.parse(JSON.parse(plan.body)).verification
      const checkArtifact =
        checkPhase === "task" ? adoption.descendant_commit : adoption.combined_artifact
      if (!checks || !checkArtifact)
        throw new Error("Adoption check procedure is missing; preserve the workspace")
      checksByPhase.set(checkPhase, { artifact: checkArtifact, checks })
    }
    assertAdoptionOperationsSettled({
      runtime: this.runtime,
      plan,
      adoption,
      workspace,
      allowUnstartedChecks: heldAfterLanding,
      phases: phases.map((checkPhase) => ({
        phase: checkPhase,
        ...checksByPhase.get(checkPhase)!,
      })),
    })
    if (heldAfterLanding) {
      const observe = this.runtime.host.observeWorktreeActivity
      if (!observe)
        throw new Error("Native worktree activity observation is unavailable; preserve it")
      const observation = await observe.call(this.runtime.host, workspace)
      if (observation.state !== "settled")
        throw new LiveActivityBlockedError(
          `Held adoption worktree has unsettled native activity; preserve it: ${observation.reason ?? "activity is unproven"}`,
        )
    }
  }

  private assertGraphWorktreeQuiescent(plan: PlanRow, workspace: string): void {
    if (this.runtime.store.attempts(plan.id).some((attempt) => attempt.workspace === workspace))
      throw new Error("Combined worktree unexpectedly has an attempt owner; preserve it")
    assertGraphWorkspaceQuiescent(this.runtime.store.effects(plan.id), workspace, (effect) =>
      this.assertGraphCheckActivitySettled(effect),
    )
  }

  private assertGraphCheckActivitySettled(effect: EffectRow): void {
    const activity = this.runtime.checkEffectActivity(effect)
    const problem = activity ? checkSettlementProblem(activity) : undefined
    if (problem)
      throw new LiveActivityBlockedError(
        `Combined worktree check process is not settled; preserve it: ${problem}`,
      )
  }

  private async assertWorktreeQuiescent(
    plan: PlanRow,
    effect: EffectRow,
    workspace: string,
    allowCancelled = false,
    mergedCheckout = false,
  ): Promise<void> {
    if (
      this.runtime.store
        .activeProjectAttempts()
        .some((attempt) => resolve(attempt.workspace) === resolve(workspace))
    )
      throw new Error("Owned worktree still has an active runner attempt; preserve it")
    if (await this.assertSpecialWorktreeQuiescent(plan, effect, workspace, allowCancelled)) return
    const attempts = this.runtime.store
      .attempts(plan.id)
      .filter((attempt) => attempt.workspace === workspace)
    if (!attempts.length)
      throw new Error("Owned worktree has no matching attempt; preserve it for reconciliation")
    for (const attempt of attempts) {
      const observed = await this.runtime.host.session(attempt.session_id, { messages: true })
      // RunnerHost null is authoritative native not-found: a missing worker has
      // nothing running, so it cannot keep its checkout forever.
      if (!observed) continue
      const ownership = await cleanupAttemptWorkerOwnership({
        runtime: this.runtime,
        plan,
        effect,
        attempt,
        session: observed,
        workspace,
      })
      const { blockers: ownershipBlockers, session } = ownership
      if (!session) continue
      // Live idle check, read from the host now: the worker is idle when its
      // session is not busy, has no pending input, permission or form, runs no
      // shell inside the worktree and has no active child session.
      const blockers = await cleanupWorkerActivityBlockers({
        runtime: this.runtime,
        attempt,
        plan,
        session,
        workspace,
        ownershipBlockers,
        mergedCheckout,
        allowCancelled,
      })
      if (blockers.length)
        throw new LiveActivityBlockedError(
          `Owned worktree worker is not idle; preserve it: ${blockers.join("; ")}`,
        )
    }
  }

  private async assertSpecialWorktreeQuiescent(
    plan: PlanRow,
    effect: EffectRow,
    workspace: string,
    allowCancelled: boolean,
  ) {
    if (effect.kind === "integration-review-worktree") {
      await this.assertIntegrationReviewQuiescent(effect, allowCancelled)
      return true
    }
    if (effect.kind.startsWith("adoption-")) {
      if (this.runtime.store.attempts(plan.id).some((attempt) => attempt.workspace === workspace))
        throw new Error("Adoption worktree unexpectedly has an attempt owner; preserve it")
      await this.assertAdoptionWorkspaceQuiescent(plan, effect, workspace, allowCancelled)
      return true
    }
    if (effect.kind === "graph-worktree") {
      this.assertGraphWorktreeQuiescent(plan, workspace)
      return true
    }
    return false
  }

  /**
   * A settled review's worktree goes once its session is quiet; unlanded fixes stay reachable
   * through `retainIntegrationReviewHead` (see `assertHeadKept`).
   */
  private async assertIntegrationReviewQuiescent(effect: EffectRow, allowCancelled: boolean) {
    const { reviewID } = JSON.parse(effect.payload) as { reviewID: string }
    const review = new IntegrationReviewStore(this.runtime.store.repository).get(reviewID)
    if (review && !allowCancelled && !["landed", "rejected", "superseded"].includes(review.state))
      throw new Error(`Auditor review ${reviewID} is ${review.state}; preserve its worktree`)
    const session = review?.sessionID
      ? await this.runtime.host.session(review.sessionID, { messages: true })
      : null
    if (session && reviewSessionUnsettled(session)) {
      if (review?.state === "superseded") {
        throw new SupersededReviewActivityBlockedError(review.id)
      }
      throw new LiveActivityBlockedError(
        "Auditor session still has unsettled native activity; preserve its review worktree",
      )
    }
  }

  /** Durable maintenance accounting separates a retained review from pending checkout cleanup. */
  private supersededReviewMaintenance(
    run: WorktreeCleanupRun,
    error?: unknown,
    completed = false,
  ) {
    if (run.source?.kind !== "integration-review-worktree") return undefined
    let reviewID: string
    try {
      const payload = JSON.parse(run.source.payload) as { reviewID?: unknown }
      if (typeof payload.reviewID !== "string") return undefined
      reviewID = payload.reviewID
    } catch {
      return undefined
    }
    const review = new IntegrationReviewStore(this.runtime.store.repository).get(reviewID)
    if (review?.state !== "superseded") return undefined
    return {
      kind: "superseded-review",
      reviewID,
      reviewState: "superseded",
      worktree: completed ? "removed" : run.removalStarted ? "removal-uncertain" : "preserved",
      cleanup: completed ? "complete" : "pending",
      ...(error === undefined ? {} : { reason: errorText(error) }),
      ...(run.retainedHead ? { retainedHead: run.retainedHead } : {}),
    }
  }

  private assertWorktreeQuiescentForRun(
    run: WorktreeCleanupRun,
    effect: EffectRow,
    mergedCheckout = true,
  ) {
    return this.runtime.timed("cleanup:assertWorktreeQuiescent", () =>
      this.assertWorktreeQuiescent(
        run.plan,
        effect,
        run.workspace,
        run.mode === "cancellation",
        mergedCheckout,
      ),
    )
  }

  private async revalidateWorktreeBeforeRemoval(
    run: WorktreeCleanupRun,
    effect: EffectRow,
  ): Promise<"stop" | "ready"> {
    if (this.heldAdoptionAfterLanding(run, effect)) {
      const status = await this.runtime.timed("cleanup:git.status", () =>
        gitAsync(run.workspace, ["status", "--porcelain"]),
      )
      if (status) throw new Error(`Owned worktree became dirty before removal; preserve ${run.workspace}`)
      const head = await this.runtime.timed("cleanup:git.rev-parse", () =>
        gitAsync(run.workspace, ["rev-parse", "HEAD"]),
      )
      await this.runtime.timed("cleanup:assertHeadMerged", () =>
        this.assertHeadKept(run, effect, head),
      )
    }
    await this.assertWorktreeQuiescentForRun(run, effect, false)
    return this.abandonIfStale(run) ? "stop" : "ready"
  }

  /** Prove accepted changes in the recorded target, falling back to legacy HEAD receipts. */
  private async assertArtifactIntegrated(attempt: AttemptRow) {
    if (!attempt.artifact) return
    const target = this.recordedIntegrationTarget(attempt.plan_id)
    try {
      const proof = await proofForArtifact(
        (run) => this.runtime.store.repository.read(run),
        this.runtime.store.planGitDirectory(attempt.plan_id),
        {
          artifact: attempt.artifact,
          attemptID: attempt.id,
          base: attempt.base_commit,
          target: target?.head,
        },
      )
      if (proof.containment.status !== "contained")
        throw new Error(
          containmentReason(
            proof.containment,
            "The accepted artifact",
            target ? `branch ${target.branch}` : "the integration branch",
          ),
        )
    } catch (error) {
      throw new Error(
        `Accepted artifact is not contained in ${
          target ? `recorded target branch ${target.branch}` : "the checkout"
        } (${errorText(error)}); preserve the worktree`,
        { cause: error },
      )
    }
  }

  /** Resolve only the plan's pinned target receipt; old receipts continue using HEAD. */
  private recordedIntegrationTarget(planID: string): { branch: string; head: string } | undefined {
    const payload = integrationTargetPayload(this.runtime.store, planID)
    return payload
      ? resolveRecordedTarget(this.runtime.store.repository, this.runtime.projectID, payload)
      : undefined
  }

  /** A worktree is removable only if its head is contained in the selected or legacy target. */
  private async assertHeadMerged(planID: string, workspace: string, head: string) {
    const base = this.runtime.store.repository.read(
      (db) =>
        db
          .query<{ base_commit: string }, [string]>(
            "SELECT base_commit FROM runner_attempts WHERE workspace=? ORDER BY started_at DESC LIMIT 1",
          )
          .get(workspace)?.base_commit,
    )
    const target = this.recordedIntegrationTarget(planID)
    const directory = this.runtime.store.planGitDirectory(planID)
    const result = await headContained(directory, head, target?.head ?? "HEAD", base)
    if (result.status === "contained") return
    throw new Error(
      `Owned worktree has unmerged commits; preserve ${workspace}${
        result.status === "ambiguous"
          ? ` (${containmentReason(
              result,
              "Its change",
              target ? `branch ${target.branch}` : "the checkout",
            )})`
          : ""
      }`,
    )
  }

  private heldAdoptionAfterLanding(run: WorktreeCleanupRun, source: EffectRow): boolean {
    if (
      run.mode !== "integration" ||
      !source.kind.startsWith("adoption-") ||
      !WORKTREE_CREATION_KINDS.includes(source.kind)
    )
      return false
    let adoptionID: unknown
    try {
      adoptionID = (JSON.parse(source.payload) as { adoptionID?: unknown }).adoptionID
    } catch {
      return false
    }
    if (typeof adoptionID !== "string") return false
    const adoption = this.runtime.store.adoption(adoptionID)
    const plan = this.runtime.store.plan(run.plan.id)
    return (
      adoption?.plan_id === run.plan.id &&
      adoption.state === "held" &&
      ["cleaning", "cleanup-blocked", "integrated"].includes(plan?.state ?? "")
    )
  }

  /**
   * A removed worktree's head must be merged. An Auditor review worktree's unlanded fixes may
   * instead leave under a durable ref that keeps them through removal and GC; if that ref cannot
   * be written, the worktree is preserved as any unmerged one is.
   */
  private async assertHeadKept(run: WorktreeCleanupRun, source: EffectRow, head: string) {
    try {
      if (this.heldAdoptionAfterLanding(run, source))
        await assertHeldAdoptionHeadContained(
          this.runtime,
          run.plan.id,
          run.workspace,
          head,
        )
      else await this.assertHeadMerged(run.plan.id, run.workspace, head)
    } catch (unmerged) {
      if (source.kind !== "integration-review-worktree") throw unmerged
      const { reviewID } = JSON.parse(source.payload) as { reviewID: string }
      try {
        const ref = await retainIntegrationReviewHead(
          this.runtime.store.planGitDirectory(run.plan.id),
          reviewID,
          head,
        )
        run.retainedHead = { head, ref }
      } catch (error) {
        throw new Error(
          `${errorText(unmerged)}; its review head could not be retained: ${errorText(error)}`,
          { cause: error },
        )
      }
    }
  }

  private completeWorktreeRemoval(effect: EffectRow, receipt: unknown, fence: number) {
    this.runtime.store.fenced(this.runtime.owner, fence, (db) => {
      const current = db
        .query<{ state: string; receipt: string | null }, [string, string]>(
          "SELECT state,receipt FROM runner_effects WHERE id=? AND plan_id=?",
        )
        .get(effect.id, effect.plan_id)
      if (!current || !["intended", "uncertain"].includes(current.state))
        throw new Error("Native cleanup effect changed before removal completion was recorded")
      const completion = {
        schema: "lazers-worktree-cleanup-completion/v1",
        ...(isRecord(receipt) ? receipt : { result: receipt }),
      }
      const appended = JSON.parse(appendRunnerEffectReceipt(current.receipt, completion)) as Record<
        string,
        unknown
      >
      const next = JSON.stringify({
        ...appended,
        ...(isRecord(receipt) ? receipt : { result: receipt }),
      })
      const changed = db
        .query(
          "UPDATE runner_effects SET state='completed',receipt=? WHERE id=? AND plan_id=? AND state IN ('intended','uncertain')",
        )
        .run(next, effect.id, effect.plan_id).changes
      if (changed !== 1) throw new Error("Native cleanup completion lost its durable effect row")
      this.runtime.store.record(effect.plan_id, effect.task_id, "EFFECT_COMPLETED", {
        effectID: effect.id,
        kind: effect.kind,
      })
    })
  }

  private abandonCleanupEffect(effect: EffectRow, fence: number) {
    this.runtime.store.fenced(this.runtime.owner, fence, (db) => {
      const plan = db
        .query<{ state: string }, [string]>("SELECT state FROM runner_plans WHERE id=?")
        .get(effect.plan_id)
      if (plan?.state === "cleaning") return
      const changed = db
        .query(
          "UPDATE runner_effects SET state=lz_runner_transition('effect',state,'failed'),receipt=? WHERE id=? AND state IN ('intended','uncertain')",
        )
        .run(
          JSON.stringify({
            notSent: true,
            superseded: true,
            reason: "Cleanup was superseded before removal",
          }),
          effect.id,
        ).changes
      if (changed)
        this.runtime.store.record(effect.plan_id, null, "EFFECT_NOT_SENT", {
          effectID: effect.id,
          kind: effect.kind,
          reason: "Cleanup was superseded before removal",
        })
    })
  }
  private isCanonicalOrPlanHome(planID: string, workspace: string): boolean {
    return (
      resolve(workspace) === resolve(this.runtime.directory) ||
      this.runtime.store.isPlanHomeWorkspace(planID, workspace)
    )
  }
  async retireCleanedWorktreeLocation(
    plan: PlanRow,
    workspace: string,
    cleanupCurrent: () => boolean,
  ) {
    const retire = this.runtime.host.retireWorktreeLocation
    if (!retire) return "unsupported"
    const target = resolve(workspace)
    if (this.isCanonicalOrPlanHome(plan.id, workspace)) return "shared-checkout"
    if (!cleanupCurrent()) return "superseded"
    if (
      this.runtime.store
        .activeProjectAttempts()
        .some((attempt) => resolve(attempt.workspace) === target)
    )
      return "reserved-by-other-attempt"
    try {
      const native = await this.runtime.timed("cleanup:host.worktrees", () =>
        this.runtime.host.worktrees(),
      )
      if (!cleanupCurrent()) return "superseded"
      if (native.some((directory) => resolve(directory) === target))
        return "native-resource-present"
      const gitWorktrees = await this.gitWorktreePaths()
      if (gitWorktrees.includes(target)) return "git-resource-present"
      try {
        lstatSync(target)
        return "filesystem-resource-present"
      } catch (error) {
        if (!isRecord(error) || error.code !== "ENOENT") return "unavailable"
      }
      if (!cleanupCurrent()) return "superseded"
      const result: WorktreeLocationRetirement = await retire.call(this.runtime.host, target)
      return cleanupCurrent() ? result : "superseded"
    } catch {
      return "unavailable"
    }
  }
  pendingOwnedWorktreeCleanup(facts: CleanupFacts): boolean {
    return facts.pending
  }

  worktreeCleanupRetryFacts(
    plan: PlanRow,
    source: EffectRow,
    workspace: string,
    graphCheckActivityRefs?: CleanupGraphCheckActivityRef[],
  ): string {
    const rowFacts = this.runtime.store.read((db) =>
      currentWorktreeCleanupRetryFacts(
        db,
        this.runtime.directory,
        this.runtime.projectID,
        plan.id,
        source,
        workspace,
      ),
    )
    return this.activityAwareRetryFacts(
      rowFacts,
      graphCheckActivityRefs ?? this.graphCheckActivityRefs(plan.id, workspace),
    )
  }

  private graphCheckActivityRefs(
    planID: string,
    workspace: string,
  ): CleanupGraphCheckActivityRef[] {
    return this.runtime.store.effects(planID).flatMap((effect) => {
      if (!effect.kind.startsWith("graph-verify:")) return []
      try {
        if (JSON.parse(effect.payload).workspace !== workspace) return []
      } catch {
        return []
      }
      return [
        {
          effectID: effect.id,
          identity: fingerprint({ effectID: effect.id, payload: effect.payload }),
        },
      ]
    })
  }

  private activityAwareRetryFacts(
    rowFacts: string,
    graphCheckActivityRefs: CleanupGraphCheckActivityRef[],
  ): string {
    const activities = graphCheckActivityRefs.flatMap(({ effectID, identity }) => {
      const activity = this.runtime.checkEffectActivityIdentity(effectID, identity)
      return activity
        ? [
            {
              effectID,
              state: activity.state,
              settled: checkSettlementProblem(activity) === undefined,
            },
          ]
        : []
    })
    return fingerprint({ rowFacts, activities })
  }

  async worktreeCleanupFactsChanged(facts: CleanupFacts): Promise<boolean> {
    for (const retry of facts.retries) {
      if (!retry.removalFound) return true
      if (retry.removalState === "completed") continue
      if (typeof retry.previousCheckedAt !== "number") return true
      if (existsSync(retry.workspace) !== retry.workspaceExists) return true
      if (retry.retryFacts !== undefined && retry.retryFacts !== retry.previousFacts) return true
      const elapsed = this.runtime.now() - retry.previousCheckedAt
      const interval = retry.liveBlocker
        ? WORKTREE_CLEANUP_LIVE_RETRY_MS
        : WORKTREE_CLEANUP_FALLBACK_MS
      if (elapsed < 0 || elapsed >= interval) return true
      // Other owned worktrees may have an independently changed blocker.
      continue
    }
    return false
  }

  async cleanupWorktrees(
    plan: PlanRow,
    fence: number,
    mode: "integration" | "cancellation" = "integration",
    facts = this.cleanupFacts(plan.id),
  ) {
    // A fallback probe is not a lifecycle change. Keep an existing hold until
    // its reason changes or native cleanup completes.
    let checkedRevision: number | undefined
    let checkedState: string | undefined
    const cleanupCurrent = () =>
      this.runtime.store.read((db) => {
        const revision = cleanupRevisionStamp(db, this.runtime.directory, plan.id)
        if (revision !== checkedRevision) {
          checkedRevision = revision
          checkedState = db
            .query<{ state: string }, [string, string]>(
              "SELECT state FROM runner_plans WHERE id=? AND project_directory=?",
            )
            .get(plan.id, this.runtime.directory)?.state
        }
        return mode === "integration"
          ? checkedState === "cleaning" || checkedState === "cleanup-blocked"
          : checkedState === "cancelled"
      })
    if (!cleanupCurrent()) return
    const effects = this.runtime.store.effects(plan.id)
    const owned = [
      ...new Set(
        effects
          .filter(
            (effect) =>
              WORKTREE_CREATION_KINDS.includes(effect.kind) && effect.state === "completed",
          )
          .map((effect) => JSON.parse(effect.receipt!).workspace as string),
      ),
    ]
    const blockers = new Map<string, string>()
    for (const workspace of owned) {
      if (this.isCanonicalOrPlanHome(plan.id, workspace))
        throw new Error("Refusing to remove the canonical or user-owned plan home checkout")
      const previous = effects.find(
        (entry) =>
          entry.kind === "worktree-remove" &&
          entry.state !== "failed" &&
          JSON.parse(entry.payload).workspace === workspace,
      )
      const effect =
        previous ??
        this.runtime.effect(plan.id, null, null, "worktree-remove", { workspace }, fence)
      if (effect.state === "completed") continue
      const run: WorktreeCleanupRun = {
        plan,
        fence,
        mode,
        workspace,
        effect,
        previous,
        cleanupCurrent,
        removalStarted: false,
        retryFacts: undefined,
        source: undefined,
        facts,
      }
      try {
        if ((await this.removeOwnedWorktree(run)) === "stop") {
          if (!cleanupCurrent()) return
          const pending = this.runtime.store.effects(plan.id).find((e) => e.id === effect.id)
          const receipt = pending?.receipt ? JSON.parse(pending.receipt) : {}
          blockers.set(
            workspace,
            receipt.lastObservation?.error ??
              receipt.error ??
              `Native cleanup remains pending: ${workspace}`,
          )
        }
      } catch (error) {
        const reason = await this.recordCleanupFailure(run, error)
        if (!cleanupCurrent()) return
        if (reason) blockers.set(workspace, reason)
      }
    }
    if (blockers.size) {
      this.recordCleanupHold(plan, fence, mode, blockers)
      return
    }
    this.settleCleanedPlan(plan, fence, mode, owned)
  }

  private beginCleanup(run: WorktreeCleanupRun) {
    const { effect, fence } = run
    if (!run.removalStarted && effect.state === "held")
      this.runtime.store.fenced(this.runtime.owner, fence, (db) =>
        db
          .query(
            "UPDATE runner_effects SET state=lz_runner_transition('effect',state,'intended') WHERE id=? AND state='held'",
          )
          .run(effect.id),
      )
    run.removalStarted = true
  }

  /** True (after abandoning the removal effect) when the plan moved on while cleanup was running. */
  private abandonIfStale(run: WorktreeCleanupRun) {
    if (run.cleanupCurrent()) return false
    this.abandonCleanupEffect(run.effect, run.fence)
    return true
  }

  private gitWorktreePaths() {
    return this.runtime.timed("cleanup:git.worktreeList", () =>
      registeredWorktreePaths(this.runtime.directory),
    )
  }

  /** The retry facts for a blocked cleanup; when they cannot be read, a fingerprint says so. */
  private retryFactsOrUnavailable(
    plan: PlanRow,
    source: EffectRow,
    workspace: string,
    graphCheckActivityRefs?: CleanupGraphCheckActivityRef[],
  ) {
    try {
      return this.worktreeCleanupRetryFacts(plan, source, workspace, graphCheckActivityRefs)
    } catch {
      return fingerprint({
        planID: plan.id,
        sourceID: source.id,
        workspace: resolve(workspace),
        workspaceExists: existsSync(workspace),
        retryFactsUnavailable: true,
      })
    }
  }

  private worktreeCreationEffect(planID: string, workspace: string): EffectRow | undefined {
    return this.runtime.store.effects(planID).find((effect) => {
      if (!WORKTREE_CREATION_KINDS.includes(effect.kind) || effect.state !== "completed")
        return false
      try {
        return JSON.parse(effect.receipt ?? "{}").workspace === workspace
      } catch {
        return false
      }
    })
  }

  private cleanupRetryFacts(run: WorktreeCleanupRun, source: EffectRow): string {
    const { plan, workspace } = run
    const memoized = run.facts.retries.find(
      (retry) => retry.sourceID === source.id && retry.workspace === workspace,
    )
    if (memoized?.retryFacts !== undefined && memoized.workspaceExists === existsSync(workspace))
      return memoized.retryFacts
    return this.retryFactsOrUnavailable(plan, source, workspace, memoized?.graphCheckActivityRefs)
  }

  /** Removes one owned worktree after proving it clean and merged. "stop" ends the whole cleanup. */
  private async removeOwnedWorktree(run: WorktreeCleanupRun): Promise<"stop" | "done"> {
    const { plan, mode, workspace } = run
    const sourceEffect = this.worktreeCreationEffect(plan.id, workspace)
    run.source = sourceEffect
    if (!sourceEffect)
      throw new Error("Owned worktree has no completed creation receipt; preserve it")
    run.retryFacts = this.cleanupRetryFacts(run, sourceEffect)
    const listed = await this.runtime.timed("cleanup:host.worktrees", () =>
      this.runtime.host.worktrees(),
    )
    if (this.abandonIfStale(run)) return "stop"
    const target = resolve(workspace)
    const listedWorkspace = listed.some((entry) => resolve(entry) === target)
    const gitRegistered = (await this.gitWorktreePaths()).includes(target)
    if (listedWorkspace && existsSync(workspace)) {
      if ((await this.verifyOwnedWorktreeRemovable(run, sourceEffect, target)) === "stop")
        return "stop"
      if (!run.cleanupCurrent()) return "stop"
      this.beginCleanup(run)
      await this.runtime.timed("cleanup:removeWorktree", () =>
        this.runtime.host.removeWorktree(workspace),
      )
    } else if (listedWorkspace || gitRegistered) {
      // A disappeared directory can still have a native/Git registration.
      // Ask the recorded native strategy to retire that exact owned path;
      // never substitute filesystem deletion or force removal.
      await this.runtime.timed("cleanup:assertWorktreeQuiescent", () =>
        this.assertWorktreeQuiescent(plan, sourceEffect, workspace, mode === "cancellation"),
      )
      this.beginCleanup(run)
      await this.runtime.timed("cleanup:removeWorktree", () =>
        this.runtime.host.removeWorktree(workspace),
      )
    } else if (existsSync(workspace))
      throw new Error(
        "Owned directory is not registered with OpenCode; preserve it for reconciliation",
      )
    return this.confirmWorktreeRemoved(run, target)
  }

  /** Clean, merged, quiescent and still registered: the proofs a registered directory needs. */
  private async verifyOwnedWorktreeRemovable(
    run: WorktreeCleanupRun,
    sourceEffect: EffectRow,
    target: string,
  ): Promise<"stop" | "ready"> {
    const { plan, mode, workspace } = run
    const status = () =>
      this.runtime.timed("cleanup:git.status", () => gitAsync(workspace, ["status", "--porcelain"]))
    const quiescent = () => this.assertWorktreeQuiescentForRun(run, sourceEffect)
    if (await status()) throw new Error(`Owned worktree is dirty; preserve ${workspace}`)
    if (this.abandonIfStale(run)) return "stop"
    const head = await gitAsync(workspace, ["rev-parse", "HEAD"])
    await this.runtime.timed("cleanup:assertHeadMerged", () =>
      this.assertHeadKept(run, sourceEffect, head),
    )
    for (const attempt of this.runtime.store
      .attempts(plan.id)
      .filter((candidate) => candidate.workspace === workspace && candidate.artifact))
      if (mode === "integration" && attempt.state === "accepted")
        await this.runtime.timed("cleanup:assertArtifactIntegrated", () =>
          this.assertArtifactIntegrated(attempt),
        )
    await quiescent()
    if (this.abandonIfStale(run)) return "stop"
    await quiescent()
    if (this.abandonIfStale(run)) return "stop"
    if (await status())
      throw new Error(`Owned worktree became dirty before removal; preserve ${workspace}`)
    const finalHead = await gitAsync(workspace, ["rev-parse", "HEAD"])
    await this.runtime.timed("cleanup:assertHeadMerged", () =>
      this.assertHeadKept(run, sourceEffect, finalHead),
    )
    const finalNative = await this.runtime.timed("cleanup:host.worktrees", () =>
      this.runtime.host.worktrees(),
    )
    if (this.abandonIfStale(run)) return "stop"
    const finalGitWorktrees = await this.gitWorktreePaths()
    if (
      !finalNative.some((entry) => resolve(entry) === target) ||
      !finalGitWorktrees.includes(target)
    )
      throw new Error("Exact owned worktree registration changed before removal; preserve it")
    // Make the exact worker and live-idle observation the last awaited proof
    // before the non-forced native removal call.
    return this.revalidateWorktreeBeforeRemoval(run, sourceEffect)
  }

  /** Native and Git both report the worktree gone: retire its location and complete the effect. */
  private async confirmWorktreeRemoved(
    run: WorktreeCleanupRun,
    target: string,
  ): Promise<"stop" | "done"> {
    const { plan, workspace, effect, fence, cleanupCurrent } = run
    const remainingNative = await this.runtime.timed("cleanup:host.worktrees", () =>
      this.runtime.host.worktrees(),
    )
    const remainingGit = await this.gitWorktreePaths()
    if (
      remainingNative.some((entry) => resolve(entry) === target) ||
      remainingGit.includes(target) ||
      existsSync(workspace)
    )
      throw new Error(`Native worktree removal is not confirmed absent: ${workspace}`)
    if (this.runtime.host.retireWorktreeLocation) this.beginCleanup(run)
    const cacheRetirement = await this.runtime.timed("cleanup:retireWorktreeLocation", () =>
      this.retireCleanedWorktreeLocation(plan, workspace, cleanupCurrent),
    )
    if (!cleanupCurrent()) return "stop"
    if (!(["unsupported", "not-loaded", "evicted"] as string[]).includes(cacheRetirement))
      throw new Error(`Native worktree location retirement is ${cacheRetirement}`)
    const maintenance = this.supersededReviewMaintenance(run, undefined, true)
    this.completeWorktreeRemoval(
      effect,
      {
        workspace,
        removed: true,
        native: true,
        cacheRetirement,
        ...(run.retainedHead ? { retainedHead: run.retainedHead } : {}),
        ...(maintenance ? { maintenance } : {}),
      },
      fence,
    )
    return cleanupCurrent() ? "done" : "stop"
  }

  /** A removal that could not be proven safe: record why, and block or hold the plan. */
  private async recordCleanupFailure(run: WorktreeCleanupRun, error: unknown) {
    const { plan, fence, workspace, effect } = run
    const reason = errorText(error)
    if (!run.retryFacts && run.source)
      run.retryFacts = this.retryFactsOrUnavailable(
        plan,
        run.source,
        workspace,
        run.facts.retries.find(
          (retry) => retry.sourceID === run.source!.id && retry.workspace === workspace,
        )?.graphCheckActivityRefs,
      )
    if (!run.cleanupCurrent() && !run.removalStarted) {
      this.abandonCleanupEffect(effect, fence)
      return
    }
    this.runtime.store.fenced(this.runtime.owner, fence, (db) => {
      const held = !run.removalStarted && (!run.previous || run.previous.state === "held")
      const current = db
        .query<{ receipt: string | null }, [string]>(
          "SELECT receipt FROM runner_effects WHERE id=? AND state IN ('held','intended','uncertain')",
        )
        .get(effect.id)
      if (!current) throw new Error("Native cleanup effect changed before uncertainty was recorded")
      const receipt = this.cleanupObservationReceipt(
        db,
        effect.id,
        current.receipt,
        reason,
        held,
        run,
        error,
      )
      const recorded = db
        .query(
          "UPDATE runner_effects SET state=lz_runner_transition('effect',state,?),receipt=? WHERE id=? AND state IN ('held','intended','uncertain')",
        )
        .run(held ? "held" : "uncertain", receipt, effect.id).changes
      if (recorded !== 1) throw new Error("Native cleanup uncertainty lost its durable effect row")
    })
    return reason
  }

  private recordCleanupHold(
    plan: PlanRow,
    fence: number,
    mode: "integration" | "cancellation",
    blockers: Map<string, string>,
  ) {
    const entries = [...blockers.entries()].sort(([a], [b]) => a.localeCompare(b))
    const [workspace, first] = entries[0]!
    const reason =
      entries.length === 1 ? first : `${first} (${entries.length - 1} other cleanup blockers)`
    let blocked = false
    this.runtime.store.fenced(this.runtime.owner, fence, (db) => {
      blocked =
        db
          .query(
            mode === "integration"
              ? "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'cleanup-blocked'),reason=?,version=version+1 WHERE id=? AND state IN ('cleaning','cleanup-blocked') AND (state<>'cleanup-blocked' OR reason IS NOT ?)"
              : "UPDATE runner_plans SET reason=?,version=version+1 WHERE id=? AND state='cancelled' AND (reason IS NULL OR reason<>?)",
          )
          .run(reason, plan.id, reason).changes === 1
      if (blocked)
        this.runtime.store.record(
          plan.id,
          null,
          mode === "integration" ? "CLEANUP_BLOCKED" : "CANCELLATION_CLEANUP_HELD",
          {
            workspace,
            reason,
            blockers: entries.map(([workspace, reason]) => ({ workspace, reason })),
          },
        )
    })
    if (!blocked) return
    if (mode === "integration")
      this.runtime.outcome(
        plan.id,
        {
          status: "cleanup-blocked",
          reason,
          artifact: plan.artifact,
          allowedActions: ["integrated", "reconcile"],
        },
        true,
      )
  }

  /** The effect receipt after one more observed blocker; a repeat of the last one only moves the check time. */
  private cleanupObservationReceipt(
    db: Database,
    effectID: string,
    currentReceipt: string | null,
    reason: string,
    held: boolean,
    run: WorktreeCleanupRun,
    error: unknown,
  ) {
    let previousError: string | undefined
    try {
      const previous = JSON.parse(currentReceipt ?? "{}") as unknown
      if (isRecord(previous) && typeof previous.error === "string") previousError = previous.error
    } catch {
      // Keep malformed legacy receipt bytes in the append-only history below.
    }
    const checkedAt = this.runtime.now()
    const live = error instanceof LiveActivityBlockedError
    let priorReceipt: Record<string, unknown> | undefined
    try {
      const parsed = JSON.parse(currentReceipt ?? "null") as unknown
      if (isRecord(parsed)) priorReceipt = parsed
    } catch {
      priorReceipt = undefined
    }
    // The same blocker observed again is not a new observation; only the check time moves. A
    // changed blocker is one child row, so the receipt document never grows with observations.
    const last = isRecord(priorReceipt?.lastObservation) ? priorReceipt.lastObservation : undefined
    const unchanged = isRecord(last) && last.error === reason && Boolean(last.notSent) === held
    const { retryFacts } = run
    const maintenance = this.supersededReviewMaintenance(run, error)
    let observationCount =
      typeof priorReceipt?.observationCount === "number" ? priorReceipt.observationCount : 0
    let base: Record<string, unknown> = priorReceipt ?? {}
    if (!priorReceipt && currentReceipt) {
      // A non-document legacy receipt stays as the first observation row.
      appendEffectObservation(db, effectID, { legacyReceipt: currentReceipt })
      observationCount++
    }
    if (!unchanged) {
      appendEffectObservation(db, effectID, {
        schema: CLEANUP_OBSERVATION_SCHEMA,
        error: reason,
        ...(held ? { notSent: true } : {}),
        ...(maintenance ? { maintenance } : {}),
        ...(retryFacts ? { retryFacts } : {}),
        retryCheckedAt: checkedAt,
      })
      observationCount++
      base = { ...base, lastObservation: { error: reason, notSent: held } }
    }
    return JSON.stringify({
      ...base,
      observationCount,
      error: previousError ?? reason,
      ...(held ? { notSent: true } : {}),
      ...(maintenance ? { maintenance } : {}),
      ...(retryFacts ? { retryFacts } : {}),
      retryCheckedAt: checkedAt,
      liveBlocker: live,
    })
  }

  /** Every owned worktree is gone: close out the plan (cancelled or integrated). */
  private settleCleanedPlan(
    plan: PlanRow,
    fence: number,
    mode: "integration" | "cancellation",
    owned: string[],
  ) {
    if (mode === "cancellation") {
      this.runtime.store.fenced(this.runtime.owner, fence, (db) => {
        db.query(
          "UPDATE runner_plans SET reason=NULL,version=version+1 WHERE id=? AND state='cancelled'",
        ).run(plan.id)
        this.runtime.store.record(plan.id, null, "CANCELLED_WORKTREES_RECONCILED", {
          directories: owned,
        })
      })
      return
    }
    let integrated = false
    this.runtime.store.fenced(this.runtime.owner, fence, (db) => {
      integrated =
        db
          .query(
            "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'integrated'),reason=NULL,version=version+1 WHERE id=? AND state IN ('cleaning','cleanup-blocked')",
          )
          .run(plan.id).changes === 1
      if (integrated)
        this.runtime.store.record(plan.id, null, "WORKTREES_RECONCILED", {
          directories: owned,
          artifact: plan.artifact,
        })
    })
    if (!integrated) return
    this.runtime.outcome(
      plan.id,
      { status: "integrated", artifact: plan.artifact, worktreesRemoved: owned },
      false,
    )
  }
}
