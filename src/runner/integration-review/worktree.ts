import { existsSync } from "node:fs"
import { resolve, sep } from "node:path"
import { isAncestorAsync } from "../integration/git.ts"
import { canonicalProjectWorktreePath } from "../workspace-location.ts"
import { gitAsync, registeredWorktreePaths } from "../artifacts.ts"
import type { IntegrationReviewRecord } from "./contract.ts"
import type { IntegrationReviewContext } from "./context.ts"
import { IntegrationReviewStore } from "./store.ts"

type ReviewWorktreeEffect = {
  id: string
  state: string
  payload: string
  receipt: string | null
}

type WorktreeObservation = {
  native: boolean
  git: boolean
  exists: boolean
  head?: string
}

function effectForReview(context: IntegrationReviewContext, reviewID: string) {
  return context.store.repository.read((db) =>
    db
      .query<ReviewWorktreeEffect, [string, string, string]>(
        `SELECT id,state,payload,receipt FROM runner_effects
         WHERE plan_id IN (
           SELECT plan_id FROM runner_integration_reviews
           WHERE project_directory=? AND id=?
         ) AND kind='integration-review-worktree'
           AND json_extract(payload,'$.reviewID')=?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(context.store.repository.projectDirectory, reviewID, reviewID),
  )
}

function payloadObject(value: string | null) {
  if (!value) return {}
  try {
    const result = JSON.parse(value) as unknown
    return result && typeof result === "object" && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function effectWorkspace(effect: ReviewWorktreeEffect, receipt = false) {
  const parsed = payloadObject(receipt ? effect.receipt : effect.payload)
  return typeof parsed.workspace === "string" ? parsed.workspace : undefined
}

function effectBase(effect: ReviewWorktreeEffect) {
  const parsed = payloadObject(effect.payload)
  return typeof parsed.base === "string" ? parsed.base : undefined
}

async function observeWorkspace(
  context: IntegrationReviewContext,
  workspace: string,
): Promise<WorktreeObservation> {
  const target = resolve(workspace)
  const parent = resolve(`${context.directory}.worktrees`)
  if (target === parent || !target.startsWith(`${parent}${sep}`))
    throw new Error("Native Auditor worktree escaped the canonical project's .worktrees parent")
  const [nativePaths, gitPaths, head] = await Promise.all([
    context.host.worktrees(),
    registeredWorktreePaths(context.directory),
    existsSync(workspace)
      ? gitAsync(workspace, ["rev-parse", "--verify", "HEAD"]).catch(() => undefined)
      : Promise.resolve(undefined),
  ])
  return {
    native: nativePaths.some((path) => resolve(path) === target),
    git: gitPaths.some((path) => resolve(path) === target),
    exists: existsSync(workspace),
    ...(head ? { head } : {}),
  }
}

function markEffect(
  context: IntegrationReviewContext,
  effectID: string,
  state: "completed" | "uncertain" | "failed",
  receipt: unknown,
) {
  context.store.repository.atomic((db) => {
    const row = db
      .query<{ state: string }, [string]>("SELECT state FROM runner_effects WHERE id=?")
      .get(effectID)
    if (!row) throw new Error("Auditor worktree effect disappeared")
    if (row.state === state) return
    db.query(
      `UPDATE runner_effects SET state=lz_runner_transition('effect',state,?),receipt=?
       WHERE id=?`,
    ).run(state, JSON.stringify(receipt), effectID)
  })
}

function createEffect(
  context: IntegrationReviewContext,
  record: IntegrationReviewRecord,
  generation: number,
  base: string,
) {
  const effectID = `integration-review-worktree:${record.id}:${generation}`
  const proposed = canonicalProjectWorktreePath(
    context.directory,
    `lazers-integration-review-${record.id}-${generation}`,
  )
  const inserted = context.store.repository.atomic((db) => {
    const existing = db
      .query<{ state: string }, [string]>("SELECT state FROM runner_effects WHERE id=?")
      .get(effectID)
    if (existing) return false
    db.query(
      `INSERT INTO runner_effects(id,plan_id,task_id,attempt_id,kind,state,payload,receipt,fence)
       VALUES(?,?,?,NULL,'integration-review-worktree','intended',?,NULL,0)`,
    ).run(
      effectID,
      record.planID,
      record.taskID,
      JSON.stringify({
        reviewID: record.id,
        generation,
        workspace: proposed,
        base,
      }),
    )
    return true
  })
  return { effectID, proposed, inserted }
}

function nextGeneration(context: IntegrationReviewContext, reviewID: string): number {
  return context.store.repository.read((db) => {
    const row = db
      .query<{ generation: number | null }, [string, string, string]>(
        `SELECT MAX(CAST(json_extract(payload,'$.generation') AS INTEGER)) AS generation
         FROM runner_effects WHERE plan_id IN (
           SELECT plan_id FROM runner_integration_reviews
           WHERE project_directory=? AND id=?
         ) AND kind='integration-review-worktree'
           AND json_extract(payload,'$.reviewID')=?`,
      )
      .get(context.store.repository.projectDirectory, reviewID, reviewID)
    return (row?.generation ?? 0) + 1
  })
}

async function completeEffect(
  context: IntegrationReviewContext,
  effectID: string,
  workspace: string,
  base: string,
  record: IntegrationReviewRecord,
  actor: string,
  requestID: string,
) {
  markEffect(context, effectID, "completed", {
    reviewID: record.id,
    workspace,
    base,
    created: true,
  })
  return new IntegrationReviewStore(context.store.repository).update(
    record.id,
    actor,
    "worktree-created",
    { workspace },
    { workspace, base },
    context.now(),
    requestID,
  )
}

async function validateRecordedWorkspace(
  context: IntegrationReviewContext,
  record: IntegrationReviewRecord,
) {
  const effect = effectForReview(context, record.id)
  const base = effect && effectBase(effect)
  if (!effect || !base) throw new Error("Auditor worktree has no creation receipt; preserve it")
  const observation = await observeWorkspace(context, record.workspace!)
  if (
    !observation.native ||
    !observation.git ||
    !observation.head ||
    !(await isAncestorAsync(record.workspace!, base, observation.head))
  )
    throw new Error(
      "Recorded Auditor worktree identity changed; preserve it for Architect reconciliation",
    )
  return record
}

async function reconcilePreviousWorktree(
  context: IntegrationReviewContext,
  record: IntegrationReviewRecord,
  previous: ReviewWorktreeEffect,
  actor: string,
  requestID: string,
) {
  const workspace = effectWorkspace(previous, previous.state === "completed")
  const base = effectBase(previous)
  if (!workspace || !base)
    throw new Error("Auditor worktree effect has no exact path and base; preserve it")
  const observed = await observeWorkspace(context, workspace)
  if (previous.state === "completed") {
    if (
      !observed.native ||
      !observed.git ||
      !observed.head ||
      !(await isAncestorAsync(workspace, base, observed.head))
    )
      throw new Error("Completed Auditor worktree receipt no longer matches native Git state")
    return new IntegrationReviewStore(context.store.repository).update(
      record.id,
      actor,
      "worktree-recovered",
      { workspace },
      { workspace, base },
      context.now(),
      requestID,
    )
  }
  if (observed.native && observed.git && observed.head === base)
    return completeEffect(context, previous.id, workspace, base, record, actor, requestID)
  if (observed.native || observed.git || observed.exists)
    throw new Error(
      "Auditor worktree creation is uncertain; preserve the exact native/Git location for reconciliation",
    )
  markEffect(context, previous.id, "failed", {
    reviewID: record.id,
    workspace,
    base,
    confirmedAbsent: true,
  })
  return undefined
}

async function createReviewWorktree(
  context: IntegrationReviewContext,
  record: IntegrationReviewRecord,
  actor: string,
  requestID: string,
) {
  const base = record.finalCommit ?? record.reviewedHead ?? record.candidateHead
  const effect = createEffect(context, record, nextGeneration(context, record.id), base)
  if (!effect.inserted)
    throw new Error(
      "Auditor worktree creation was already attempted; inspect its exact recorded path",
    )
  try {
    const returned = await context.host.worktree({ directory: effect.proposed, base })
    const observed = await observeWorkspace(context, returned)
    if (!observed.native || !observed.git || observed.head !== base)
      throw new Error("Native Auditor worktree did not resolve to the exact requested candidate")
    return completeEffect(context, effect.effectID, returned, base, record, actor, requestID)
  } catch (error) {
    let observed: WorktreeObservation | undefined
    try {
      observed = await observeWorkspace(context, effect.proposed)
    } catch {
      // Preserve uncertainty when even the resource inventory cannot be read.
    }
    if (observed?.native && observed.git && observed.head === base)
      return completeEffect(
        context,
        effect.effectID,
        effect.proposed,
        base,
        record,
        actor,
        requestID,
      )
    markEffect(context, effect.effectID, "uncertain", {
      reviewID: record.id,
      workspace: effect.proposed,
      base,
      error: error instanceof Error ? error.message : String(error),
    })
    throw new Error(
      `Auditor worktree creation is uncertain; preserve it and inspect before retrying: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}

/** Create or reconcile only the exact journaled native path; uncertain effects are never replayed. */
export async function ensureIntegrationReviewWorktree(
  context: IntegrationReviewContext,
  record: IntegrationReviewRecord,
  actor: string,
  requestID: string,
): Promise<IntegrationReviewRecord> {
  if (record.workspace) return validateRecordedWorkspace(context, record)
  const previous = effectForReview(context, record.id)
  if (previous) {
    const recovered = await reconcilePreviousWorktree(context, record, previous, actor, requestID)
    if (recovered) return recovered
  }
  return createReviewWorktree(context, record, actor, requestID)
}
