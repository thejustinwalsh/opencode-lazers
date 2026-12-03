import type { EffectRow, RunnerStore } from "../store.ts"
import { IntegrationReviewStore } from "../integration-review/store.ts"
import { errorText } from "../runtime-helpers.ts"

type ReviewCleanupRun = {
  source: EffectRow | undefined
  removalStarted: boolean
  retainedHead?: { head: string; ref: string }
}

function reviewIDFromSource(source: EffectRow): string | undefined {
  try {
    const payload = JSON.parse(source.payload) as { reviewID?: unknown }
    return typeof payload.reviewID === "string" ? payload.reviewID : undefined
  } catch {
    return undefined
  }
}

function reviewWorktreeState(run: ReviewCleanupRun, completed: boolean) {
  if (completed) return "removed"
  return run.removalStarted ? "removal-uncertain" : "preserved"
}

function reviewMaintenanceRecord(
  run: ReviewCleanupRun,
  reviewID: string,
  error: unknown,
  completed: boolean,
) {
  return {
    kind: "superseded-review",
    reviewID,
    reviewState: "superseded",
    worktree: reviewWorktreeState(run, completed),
    cleanup: completed ? "complete" : "pending",
    ...(error === undefined ? {} : { reason: errorText(error) }),
    ...(run.retainedHead ? { retainedHead: run.retainedHead } : {}),
  }
}

/** Distinguish intentionally preserved superseded review work from pending checkout cleanup. */
export function supersededReviewMaintenance(
  run: ReviewCleanupRun,
  store: RunnerStore,
  error?: unknown,
  completed = false,
) {
  const source = run.source
  if (source?.kind !== "integration-review-worktree") return undefined
  const reviewID = reviewIDFromSource(source)
  if (!reviewID) return undefined
  const review = new IntegrationReviewStore(store.repository).get(reviewID)
  if (review?.state !== "superseded") return undefined
  return reviewMaintenanceRecord(run, reviewID, error, completed)
}
