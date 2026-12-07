import type { RuntimeJournal } from "./runtime-journal.ts"
import type { Database } from "bun:sqlite"
import { existsSync, lstatSync } from "node:fs"
import { resolve } from "node:path"
import { fingerprint } from "../identity.ts"
import { CodeReviewIntegrationTargetStore } from "../code-review/integrations/target-store.ts"
import { cleanupRevisionStamp } from "../observability/cleanup-revision.ts"
import {
  artifactDrift,
  gitAsync,
  registeredWorktreePaths,
  worktreeDirtyPaths,
} from "./artifacts.ts"
import { planIs } from "./identity-read.ts"
import type { WorktreeLocationRetirement } from "./host.ts"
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
import { assertAdoptionWorkspaceQuiescent as assertAdoptionWorkspaceQuiescentByEvidence } from "./cleanup/adoption-workspace.ts"
import { heldAdoptionAfterLanding } from "./cleanup/adoption-workspace.ts"
import { assertHeldAdoptionHeadContained } from "./cleanup/adoption-target.ts"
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
import { revalidateHeldAdoptionAfterNativeObservation } from "./cleanup/held-adoption-revalidation.ts"
import { assignTaskPhase, releaseTaskPhase, taskPhase } from "./task-phase.ts"
import { supersededReviewMaintenance } from "./cleanup/review-maintenance.ts"
import { IntegrationReviewStore } from "./integration-review/store.ts"
import { finalHandoffRef } from "./commit-handoff-finalize.ts"
import { latestCommitHandoff } from "./commit-handoff-store.ts"
import { retainCommit, retainIntegrationReviewHead } from "./integration/source-retention.ts"
import { nativeSessionHasActivity } from "./host.ts"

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
type RetiredLocationResult = WorktreeLocationRetirement | "unsupported" | "not-loaded" | "evicted"
type ReviewMaintenance = ReturnType<typeof supersededReviewMaintenance>

function maintenanceField(maintenance: ReviewMaintenance) {
  return maintenance ? { maintenance } : {}
}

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
      dataDirectory: TaskRuntime["dataDirectory"]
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
    await assertAdoptionWorkspaceQuiescentByEvidence({
      runtime: this.runtime,
      plan,
      effect,
      workspace,
      allowCancelled,
      liveActivityError: (message) => new LiveActivityBlockedError(message),
    })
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
      const policy = JSON.parse(attempt.policy) as { commitHandoff?: unknown }
      if (policy.commitHandoff === true && attempt.artifact) {
        const handoff = this.runtime.store.read((db) =>
          latestCommitHandoff(db, { attemptID: attempt.id, assignmentID: attempt.message_id }),
        )
        let drift
        try {
          drift = await artifactDrift(
            workspace,
            attempt.artifact,
            handoff?.selectedPaths ?? [],
            handoff?.sourceHead,
          )
        } catch (error) {
          throw new LiveActivityBlockedError(
            `Approved task workspace drift could not be observed; preserve it: ${errorText(error)}`,
          )
        }
        // A retry after the path-only CAS below legitimately has HEAD at the approved artifact;
        // that is not a source advance. Any other changed head or dirty path remains a blocker.
        if (drift.paths.length || (drift.headChanged && drift.head !== attempt.artifact))
          throw new LiveActivityBlockedError(
            `Approved task workspace has unaccounted edits or advanced source; preserve it: ${drift.paths.slice(0, 20).join(", ")}`,
          )
      }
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
      const activity = await this.runtime.host.observeWorktreeActivity?.(workspace)
      if (activity?.state !== "settled")
        throw new LiveActivityBlockedError(
          activity?.reason ?? "Native review checkout activity is unavailable",
        )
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
    this.assertIntegrationReviewEligible(review, reviewID, allowCancelled)
    const session = review?.sessionID
      ? await this.runtime.host.session(review.sessionID, { messages: true })
      : null
    this.assertIntegrationReviewSessionSettled(review, session)
  }

  private assertIntegrationReviewEligible(
    review: ReturnType<IntegrationReviewStore["get"]>,
    reviewID: string,
    allowCancelled: boolean,
  ) {
    if (review && !allowCancelled && !["landed", "rejected", "superseded"].includes(review.state))
      throw new Error(`Auditor review ${reviewID} is ${review.state}; preserve its worktree`)
  }

  private assertIntegrationReviewSessionSettled(
    review: ReturnType<IntegrationReviewStore["get"]>,
    session: Awaited<ReturnType<TaskRuntime["host"]["session"]>>,
  ) {
    if (!session || !nativeSessionHasActivity(session)) return
    if (review?.state === "superseded") throw new SupersededReviewActivityBlockedError(review.id)
    throw new LiveActivityBlockedError(
      "Auditor session still has unsettled native activity; preserve its review worktree",
    )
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
    if (
      heldAdoptionAfterLanding({
        mode: run.mode,
        planID: run.plan.id,
        source: effect,
        store: this.runtime.store,
      })
    ) {
      const status = await this.runtime.timed("cleanup:git.status", () =>
        gitAsync(run.workspace, ["status", "--porcelain"]),
      )
      if (status)
        throw new Error(`Owned worktree became dirty before removal; preserve ${run.workspace}`)
      const head = await this.runtime.timed("cleanup:git.rev-parse", () =>
        gitAsync(run.workspace, ["rev-parse", "HEAD"]),
      )
      await this.runtime.timed("cleanup:assertHeadMerged", () =>
        this.assertHeadKept(run, effect, head),
      )
    }
    await this.assertWorktreeQuiescentForRun(run, effect, false)
    if (this.abandonIfStale(run)) return "stop"
    const heldRevalidation = await revalidateHeldAdoptionAfterNativeObservation({
      mode: run.mode,
      planID: run.plan.id,
      source: effect,
      workspace: run.workspace,
      store: this.runtime.store,
      isCurrent: () => !this.abandonIfStale(run),
      readStatus: () =>
        this.runtime.timed("cleanup:git.status", () =>
          gitAsync(run.workspace, ["status", "--porcelain"]),
        ),
      readHead: () =>
        this.runtime.timed("cleanup:git.rev-parse", () =>
          gitAsync(run.workspace, ["rev-parse", "HEAD"]),
        ),
      assertHeadContained: (head) =>
        this.runtime.timed("cleanup:assertHeadMerged", () =>
          this.assertHeadKept(run, effect, head),
        ),
    })
    if (heldRevalidation === "stop") return "stop"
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

  /**
   * A removed worktree's head must be merged. An Auditor review worktree's unlanded fixes may
   * instead leave under a durable ref that keeps them through removal and GC; if that ref cannot
   * be written, the worktree is preserved as any unmerged one is.
   */
  private async assertHeadKept(run: WorktreeCleanupRun, source: EffectRow, head: string) {
    try {
      if (
        heldAdoptionAfterLanding({
          mode: run.mode,
          planID: run.plan.id,
          source,
          store: this.runtime.store,
        })
      )
        await assertHeldAdoptionHeadContained(this.runtime, run.plan.id, run.workspace, head)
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

  private removalEffect(planID: string, workspace: string) {
    return (
      this.runtime.store.read((db) =>
        db
          .query<EffectRow, [string, string]>(
            "SELECT id,plan_id,task_id,attempt_id,kind,state,payload,receipt,fence FROM runner_effects WHERE plan_id=? AND kind='worktree-remove' AND state<>'failed' AND json_extract(payload,'$.workspace')=? LIMIT 1",
          )
          .get(planID, workspace),
      ) ?? undefined
    )
  }

  async retireFinishedCheckout(fence: number): Promise<number | undefined> {
    const next = this.runtime.store.read((db) =>
      db
        .query<
          {
            kind: "review" | "verification"
            id: string
            planID: string
            taskID: string | null
            workspace: string
            due: number
          },
          [string, number]
        >(
          `WITH candidates(kind,id,planID,taskID,workspace,updated) AS (
            SELECT 'review',r.id,r.plan_id,r.task_id,r.workspace,r.updated_at
            FROM runner_integration_reviews r WHERE r.project_directory=?1 AND r.state IN ('landed','superseded') AND r.workspace IS NOT NULL
            AND EXISTS (SELECT 1 FROM runner_effects creation WHERE creation.plan_id=r.plan_id
              AND creation.kind='integration-review-worktree' AND creation.state='completed'
              AND json_extract(creation.payload,'$.reviewID')=r.id AND json_extract(creation.receipt,'$.workspace')=r.workspace)
            UNION ALL
            SELECT 'verification',h.handoff_id,a.plan_id,a.task_id,h.checked_workspace,h.updated_at
            FROM runner_attempts a JOIN runner_commit_handoffs h ON h.attempt_id=a.id
            WHERE a.project_directory=?1 AND a.state='accepted' AND h.checked_workspace IS NOT NULL
              AND a.artifact IS NOT NULL AND h.final_commit=a.artifact
            UNION ALL
            SELECT 'verification',h.handoff_id,a.plan_id,a.task_id,paths.value,h.updated_at
            FROM runner_attempts a JOIN runner_commit_handoffs h ON h.attempt_id=a.id, json_each(h.retired_workspaces) paths
            WHERE a.project_directory=?1 AND paths.type='text' AND paths.value IS NOT h.checked_workspace
          )
          SELECT c.*,coalesce(json_extract(e.receipt,'$.retryCheckedAt') + ?2,0) AS due
          FROM candidates c JOIN runner_plans p ON p.id=c.planID
          LEFT JOIN runner_effects e ON e.plan_id=c.planID AND e.kind='worktree-remove'
            AND json_extract(e.payload,'$.workspace')=c.workspace AND e.state<>'failed'
          WHERE p.state NOT IN ('cleaning','cleanup-blocked','cancelled') AND (e.id IS NULL OR e.state<>'completed')
            AND (c.kind='review' OR (
              NOT EXISTS (SELECT 1 FROM runner_attempts a WHERE a.project_directory=?1
                AND a.workspace=c.workspace AND a.state IN ('preparing','running','verifying'))
              AND NOT EXISTS (SELECT 1 FROM runner_commit_handoffs other JOIN runner_attempts a ON a.id=other.attempt_id
                WHERE a.project_directory=?1 AND other.checked_workspace=c.workspace AND a.state IN ('preparing','running','verifying'))))
          ORDER BY due,c.updated,c.id LIMIT 1`,
        )
        .get(this.runtime.directory, WORKTREE_CLEANUP_FALLBACK_MS),
    )
    if (!next) return
    const delay = next.due - this.runtime.now()
    if (delay > 0) return delay
    const plan = this.runtime.store.plan(next.planID)
    if (!plan) return
    const reviews = new IntegrationReviewStore(this.runtime.store.repository)
    const current = () => {
      if (next.kind === "verification")
        return Boolean(
          this.runtime.store.read((db) =>
            db
              .query(
                `SELECT 1 FROM runner_commit_handoffs h JOIN runner_attempts a ON a.id=h.attempt_id
          WHERE h.handoff_id=?1 AND a.plan_id=?2 AND a.project_directory=?3
            AND ((h.checked_workspace=?4 AND a.state='accepted' AND h.final_commit=a.artifact)
              OR (h.checked_workspace IS NOT ?4 AND EXISTS (SELECT 1 FROM json_each(h.retired_workspaces) WHERE value=?4)))
            AND NOT EXISTS (SELECT 1 FROM runner_attempts busy WHERE busy.workspace=?4 AND busy.state IN ('preparing','running','verifying'))
            AND NOT EXISTS (SELECT 1 FROM runner_commit_handoffs other JOIN runner_attempts active ON active.id=other.attempt_id
              WHERE other.checked_workspace=?4 AND active.state IN ('preparing','running','verifying'))`,
              )
              .get(next.id, plan.id, this.runtime.directory, next.workspace),
          ),
        )
      const review = reviews.get(next.id)
      return Boolean(
        review &&
        review.workspace === next.workspace &&
        (review.state === "landed" || review.state === "superseded"),
      )
    }
    if (!current()) return WORKTREE_CLEANUP_FALLBACK_MS
    const previous = this.removalEffect(plan.id, next.workspace)
    if (previous?.state === "completed") return 0
    const effect =
      previous ??
      this.runtime.effect(
        plan.id,
        next.taskID,
        null,
        "worktree-remove",
        { workspace: next.workspace },
        fence,
      )
    const run: WorktreeCleanupRun = {
      plan,
      fence,
      mode: "integration",
      workspace: next.workspace,
      effect,
      previous,
      cleanupCurrent: current,
      removalStarted: false,
      retryFacts: undefined,
      source: undefined,
      facts: this.cleanupFacts(plan.id),
    }
    try {
      if (this.isCanonicalOrPlanHome(plan.id, next.workspace))
        throw new Error("Review checkout is also the project or plan home; preserve it")
      if (next.kind === "review") await this.removeOwnedWorktree(run)
      else {
        await this.removeVerificationCheckout(
          plan,
          next.workspace,
          current,
          async () => {
            const head = await gitAsync(next.workspace, ["rev-parse", "HEAD"])
            const accepted = this.runtime.store.read((db) =>
              db
                .query<{ final_commit: string }, [string, string, string]>(
                  "SELECT h.final_commit FROM runner_commit_handoffs h JOIN runner_attempts a ON a.id=h.attempt_id WHERE h.handoff_id=? AND h.checked_workspace=? AND h.checked_commit=? AND h.final_commit=a.artifact AND a.state='accepted'",
                )
                .get(next.id, next.workspace, head),
            )
            if (
              accepted &&
              (await gitAsync(next.workspace, [
                "rev-parse",
                "--verify",
                finalHandoffRef(next.id),
              ]).catch(() => undefined)) === accepted.final_commit
            )
              return head
            await this.assertHeadMerged(plan.id, next.workspace, head).catch(async (error) => {
              if (
                !plan.artifact ||
                (await headContained(next.workspace, head, plan.artifact)).status !== "contained"
              )
                throw error
            })
            return head
          },
          () => this.beginCleanup(run),
        )
        if (current()) {
          this.beginCleanup(run)
          await this.confirmWorktreeRemoved(run, resolve(next.workspace))
        }
      }
    } catch (error) {
      const reason = await this.recordCleanupFailure(run, error)
      const prior = previous?.receipt ? JSON.parse(previous.receipt) : null
      if (reason && (prior?.lastObservation?.error ?? prior?.error) !== reason)
        for (const taskID of next.taskID
          ? [next.taskID]
          : this.runtime.store.nodes(plan.id).map((node) => node.task_id)) {
          this.runtime.store.record(plan.id, taskID, "WORKTREE_CLEANUP_HELD", {
            workspace: next.workspace,
            reason,
          })
        }
    }
    return 0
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
    const waitingOnAuditor = new Set<string>()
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
          if (receipt.liveBlocker === true && receipt.maintenance?.kind === "superseded-review")
            waitingOnAuditor.add(workspace)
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
        if (reason) {
          blockers.set(workspace, reason)
          if (error instanceof SupersededReviewActivityBlockedError) waitingOnAuditor.add(workspace)
        }
      }
    }
    if (cleanupCurrent()) {
      const candidateBlockers = await this.removeCommitHandoffWorkspacesForPlan(
        plan,
        cleanupCurrent,
        fence,
        mode,
        facts,
      )
      if (!cleanupCurrent()) return
      for (const [workspace, reason] of candidateBlockers) blockers.set(workspace, reason)
    }
    if (blockers.size) {
      this.recordCleanupHold(plan, fence, mode, blockers, waitingOnAuditor.size === blockers.size)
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
      try {
        if ((await this.verifyOwnedWorktreeRemovable(run, sourceEffect, target)) === "stop")
          return "stop"
      } catch (error) {
        // A commit-bound candidate no longer depends on the worker checkout. If the worker source
        // must be retained for unapproved drift, retire the settled private candidate anyway; a
        // blocked source must not orphan a completed check checkout. Candidate occupancy/activity
        // remains recoverable and is deliberately ignored here.
        throw error
      }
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
      if (this.abandonIfStale(run)) return "stop"
      // A restored checkout is no longer just an orphan registration. Prove it
      // clean and contained before asking the non-forced native strategy to remove it.
      if (existsSync(workspace)) {
        try {
          if ((await this.verifyOwnedWorktreeRemovable(run, sourceEffect, target)) === "stop")
            return "stop"
        } catch (error) {
          throw error
        }
      }
      if (!run.cleanupCurrent()) return "stop"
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

  /**
   * A commit-bound check has its own native checkout. It is deliberately not an attempt workspace,
   * so the ordinary worker ownership proof cannot discover it. Remove it only after the owning
   * attempt checkout has passed its normal quiescence proof. A dirty or active candidate remains
   * recoverable and blocks removal.
   */
  private async removeCommitHandoffWorkspacesForPlan(
    plan: PlanRow,
    cleanupCurrent: () => boolean,
    fence: number,
    mode: WorktreeCleanupRun["mode"],
    facts: CleanupFacts,
  ): Promise<Map<string, string>> {
    const blockers = new Map<string, string>()
    const pageSize = 100
    let afterHandoffRowID = 0
    for (;;) {
      const handoffs = this.runtime.store.read((db) =>
        db
          .query<
            {
              rowid: number
              handoff_id: string
              checked_workspace: string | null
              retired_workspaces: string
            },
            [string, number, number]
          >(
            `SELECT h.rowid,h.handoff_id,h.checked_workspace,h.retired_workspaces
             FROM runner_commit_handoffs h JOIN runner_attempts a ON a.id=h.attempt_id
             WHERE a.plan_id=? AND h.rowid>?
             ORDER BY h.rowid LIMIT ?`,
          )
          .all(plan.id, afterHandoffRowID, pageSize),
      )
      for (const handoff of handoffs) {
        afterHandoffRowID = handoff.rowid
        let retired: string[] = []
        try {
          const parsed: unknown = JSON.parse(handoff.retired_workspaces)
          if (Array.isArray(parsed))
            retired = parsed.filter((path): path is string => typeof path === "string")
        } catch {
          blockers.set(
            handoff.checked_workspace ?? `commit-handoff:${handoff.rowid}`,
            "Commit-bound candidate cleanup has invalid retired paths",
          )
          continue
        }
        // A requested leaf may belong to another native checkout after a naming collision.
        // Only paths returned by the host belong to this handoff.
        const candidates = [
          ...new Set(
            [handoff.checked_workspace, ...retired].filter((path): path is string => Boolean(path)),
          ),
        ]
        for (const candidate of candidates) {
          try {
            const previous = this.removalEffect(plan.id, candidate)
            if (this.isCanonicalOrPlanHome(plan.id, candidate))
              throw new Error("Preserve the project or plan home checkout")
            if (previous?.state === "completed") {
              if (existsSync(candidate))
                throw new Error(
                  "Another checkout occupies a retired verification path; preserve it",
                )
              continue
            }
            const run: WorktreeCleanupRun = {
              plan,
              workspace: candidate,
              fence,
              mode,
              facts,
              previous,
              cleanupCurrent,
              effect:
                previous ??
                this.runtime.effect(
                  plan.id,
                  null,
                  null,
                  "worktree-remove",
                  { workspace: candidate },
                  fence,
                ),
              source: undefined,
              retryFacts: undefined,
              removalStarted: false,
            }
            await this.removeVerificationCheckout(
              plan,
              candidate,
              cleanupCurrent,
              async () => {
                const head = await gitAsync(candidate, ["rev-parse", "HEAD"])
                const ref = `refs/lazers/verification/${Buffer.from(handoff.handoff_id).toString("hex")}/${head}`
                await retainCommit(candidate, ref, head)
                run.retainedHead = { ref, head }
                return head
              },
              () => this.beginCleanup(run),
            )
            if (cleanupCurrent()) {
              this.beginCleanup(run)
              await this.confirmWorktreeRemoved(run, resolve(candidate))
            }
          } catch (error) {
            blockers.set(candidate, errorText(error))
          }
        }
      }
      if (handoffs.length < pageSize) break
    }
    return blockers
  }

  private async removeVerificationCheckout(
    plan: PlanRow,
    candidate: string,
    cleanupCurrent: () => boolean,
    checkHead?: () => Promise<string>,
    beginRemoval?: () => void,
  ) {
    const pageSize = 100
    let afterEffectRowID = 0
    for (;;) {
      const effects = this.runtime.store.read((db) =>
        db
          .query<EffectRow & { cleanup_rowid: number }, [string, number, string, number]>(
            `SELECT e.rowid AS cleanup_rowid,e.id,e.plan_id,e.task_id,e.attempt_id,
                        e.kind,e.state,e.payload,e.receipt,e.fence
                 FROM runner_effects e
                 WHERE e.plan_id=? AND e.rowid>? AND
                   (e.kind LIKE 'verify:%' OR e.kind='mechanical-fix') AND
                   json_extract(e.payload,'$.workspace')=?
                 ORDER BY e.rowid LIMIT ?`,
          )
          .all(plan.id, afterEffectRowID, candidate, pageSize),
      )
      for (const effect of effects) {
        afterEffectRowID = effect.cleanup_rowid
        const activity = this.runtime.checkEffectActivity(effect)
        const problem = activity ? checkSettlementProblem(activity) : undefined
        if (problem)
          throw new LiveActivityBlockedError(
            `Commit-bound candidate check is not settled; preserve it: ${problem}`,
          )
      }
      if (effects.length < pageSize) break
    }
    const listed = await this.runtime.timed("cleanup:host.worktrees", () =>
      this.runtime.host.worktrees(),
    )
    const nativeListed = listed.some((entry) => resolve(entry) === resolve(candidate))
    if (!nativeListed && !existsSync(candidate)) {
      if ((await this.gitWorktreePaths()).includes(resolve(candidate)))
        throw new Error("Verification checkout still has a Git registration")
      return
    }
    if (!nativeListed && existsSync(candidate))
      throw new LiveActivityBlockedError(
        "Verification checkout still exists outside the native inventory; preserve it",
      )
    const observe = this.runtime.host.observeWorktreeActivity
    if (!observe)
      throw new LiveActivityBlockedError(
        "Native worktree activity observation is unavailable; preserve the candidate",
      )
    let activity = await this.runtime.timed("cleanup:observeCommitHandoffWorktree", () =>
      observe.call(this.runtime.host, candidate),
    )
    if (activity.state === "unsettled")
      throw new LiveActivityBlockedError(
        `Commit-bound candidate has native activity; preserve it: ${activity.reason}`,
      )
    if (existsSync(candidate)) {
      const status = await gitAsync(candidate, ["status", "--porcelain", "--untracked-files=all"])
      if (status)
        throw new LiveActivityBlockedError(
          `Commit-bound candidate checkout is dirty; preserve it: ${status.slice(0, 1000)}`,
        )
    }
    if (!cleanupCurrent()) return
    const removableHead = nativeListed && checkHead ? await checkHead() : undefined
    // Re-observe immediately before removal: a shell can start after the first read.
    activity = await this.runtime.timed("cleanup:observeCommitHandoffWorktree", () =>
      observe.call(this.runtime.host, candidate),
    )
    if (activity.state === "unsettled")
      throw new LiveActivityBlockedError(
        `Commit-bound candidate has native activity; preserve it: ${activity.reason}`,
      )
    if (removableHead && removableHead !== (await gitAsync(candidate, ["rev-parse", "HEAD"])))
      throw new LiveActivityBlockedError(
        "Verification checkout HEAD changed during cleanup; preserve it",
      )
    if (!cleanupCurrent()) return
    if (nativeListed) beginRemoval?.()
    if (nativeListed)
      await this.runtime.timed("cleanup:removeCommitHandoffWorktree", () =>
        this.runtime.host.removeWorktree(candidate),
      )
    else if (this.runtime.host.retireWorktreeLocation) {
      const retiredState = await this.runtime.timed("cleanup:retireCommitHandoffWorktree", () =>
        this.runtime.host.retireWorktreeLocation!(candidate),
      )
      if (
        retiredState === "active-session" ||
        retiredState === "current-location" ||
        retiredState === "unavailable"
      )
        throw new LiveActivityBlockedError(
          `Commit-bound candidate location could not be retired (${retiredState}); preserve it`,
        )
    }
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
    const initiallyDirty = await status()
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
    if (initiallyDirty) {
      await quiescent()
      if (!(await this.normalizeApprovedCommitBoundWorkspace(run, head)))
        throw new Error(`Owned worktree is dirty; preserve ${workspace}`)
    }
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

  /**
   * A commit-bound private worker checkout may still contain the exact selected bytes in its
   * source tree. Once native activity is quiescent, move only the index and HEAD to the already
   * approved tree so the native worktree can be retired without touching any worktree byte.
   * Shared/canonical checkouts and any unrelated staged, tracked, or untracked path remain
   * untouched and block cleanup.
   */
  private async normalizeApprovedCommitBoundWorkspace(
    run: WorktreeCleanupRun,
    sourceHead: string,
  ): Promise<boolean> {
    const { plan, workspace } = run
    if (this.isCanonicalOrPlanHome(plan.id, workspace)) return false
    const attempts = this.runtime.store
      .attempts(plan.id)
      .filter((attempt) => attempt.workspace === workspace && attempt.artifact)
    if (attempts.length !== 1) return false
    let normalized = false
    for (const attempt of attempts) {
      const policy = JSON.parse(attempt.policy) as { commitHandoff?: unknown }
      if (policy.commitHandoff !== true || !attempt.artifact) return false
      const handoff = this.runtime.store.read((db) =>
        latestCommitHandoff(db, { attemptID: attempt.id, assignmentID: attempt.message_id }),
      )
      if (!handoff || handoff.sourceHead !== sourceHead || !handoff.selectedPaths.length)
        return false
      const drift = await artifactDrift(
        workspace,
        attempt.artifact,
        handoff.selectedPaths,
        handoff.sourceHead,
      )
      if (drift.headChanged || drift.paths.length) return false
      const dirty = await worktreeDirtyPaths(workspace, sourceHead)
      const selected = new Set(handoff.selectedPaths)
      if (!dirty.length || dirty.some((path) => !selected.has(path))) return false
      // Merge only the index, then CAS HEAD to the approved tree. This preserves every worktree
      // byte, including an untracked selected file; native non-forced removal remains the final
      // authority if a concurrent or unrelated edit is present.
      const before = await gitAsync(workspace, ["rev-parse", "HEAD"])
      if (before !== sourceHead) return false
      // Merge the index only. This protects a staged value that differs from the approved
      // worktree bytes; artifactDrift rejected that case above, so no real-index staging is
      // needed and no worktree byte is written.
      await gitAsync(workspace, ["read-tree", "-i", "-m", sourceHead, attempt.artifact])
      if ((await gitAsync(workspace, ["rev-parse", "HEAD"])) !== before) return false
      await gitAsync(workspace, ["update-ref", "HEAD", attempt.artifact, sourceHead])
      const after = await gitAsync(workspace, ["rev-parse", "HEAD"])
      if (
        after !== attempt.artifact ||
        (await worktreeDirtyPaths(workspace, attempt.artifact)).length
      )
        return false
      normalized = true
    }
    return normalized
  }

  /** Native and Git both report the worktree gone: retire its location and complete the effect. */
  private async confirmWorktreeRemoved(
    run: WorktreeCleanupRun,
    target: string,
  ): Promise<"stop" | "done"> {
    const { workspace, effect, fence, cleanupCurrent } = run
    await this.assertRemovalConfirmedAbsent(run, target)
    const cacheRetirement = await this.retireRemovedWorktreeLocation(run)
    if (cacheRetirement === undefined) return "stop"
    const maintenance = supersededReviewMaintenance(run, this.runtime.store, undefined, true)
    this.completeWorktreeRemoval(
      effect,
      this.removedWorktreeReceipt(run, cacheRetirement, maintenance),
      fence,
    )
    return cleanupCurrent() ? "done" : "stop"
  }

  private async assertRemovalConfirmedAbsent(run: WorktreeCleanupRun, target: string) {
    const { workspace } = run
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
  }

  private async retireRemovedWorktreeLocation(
    run: WorktreeCleanupRun,
  ): Promise<RetiredLocationResult | undefined> {
    const { plan, workspace, cleanupCurrent } = run
    if (this.runtime.host.retireWorktreeLocation) this.beginCleanup(run)
    const cacheRetirement = await this.runtime.timed("cleanup:retireWorktreeLocation", () =>
      this.retireCleanedWorktreeLocation(plan, workspace, cleanupCurrent),
    )
    if (!cleanupCurrent()) return undefined
    if (
      cacheRetirement === "unsupported" ||
      cacheRetirement === "not-loaded" ||
      cacheRetirement === "evicted"
    )
      return cacheRetirement
    throw new Error(`Native worktree location retirement is ${cacheRetirement}`)
  }

  private removedWorktreeReceipt(
    run: WorktreeCleanupRun,
    cacheRetirement: RetiredLocationResult,
    maintenance: ReviewMaintenance,
  ) {
    return {
      workspace: run.workspace,
      removed: true,
      native: true,
      cacheRetirement,
      ...(run.retainedHead ? { retainedHead: run.retainedHead } : {}),
      ...maintenanceField(maintenance),
    }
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
    const maintenance = supersededReviewMaintenance(run, this.runtime.store, error)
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
        maintenance,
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
    cleanupOnly: boolean,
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
      if (mode === "integration") {
        // A changed blocker may now need an Architect. Only pure Auditor waits are automatic.
        if (cleanupOnly) {
          for (const node of this.runtime.store.nodes(plan.id)) {
            const phase = taskPhase(db, node.task_id)
            if (
              !phase ||
              phase.phase === "available" ||
              (phase.phase === "cleanup" && phase.operation_id === plan.id)
            )
              assignTaskPhase(db, plan.id, node.task_id, "cleanup", plan.id, null)
          }
        } else releaseTaskPhase(db, plan.id)
      }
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
    maintenance: ReviewMaintenance,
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
        ...maintenanceField(maintenance),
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
      ...maintenanceField(maintenance),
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
      if (integrated) releaseTaskPhase(db, plan.id)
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
