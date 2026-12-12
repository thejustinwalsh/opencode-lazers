import { readReviewWatchIn } from "../../runner/pr-delivery/review-watch.ts"
import type { Database } from "bun:sqlite"
import { readPrDeliveryIn } from "../../runner/pr-delivery/store.ts"
import { TaskPrDeliverySchema } from "./contract.ts"

const projection = TaskPrDeliverySchema.strip()

export function readTaskPrDeliveryIn(db: Database, project: string, targetID: string) {
  const delivery = readPrDeliveryIn(db, project, targetID)
  if (!delivery) return
  const review = readReviewWatchIn(db, project, targetID)
  if (review?.state !== "mergeReady") return projection.parse({ ...delivery, review })
  const submitted = db
    .query(
      "SELECT 1 FROM runner_pr_review_actions WHERE project_directory=? AND target_id=? AND id=? AND disposition='submitted'",
    )
    .get(project, targetID, review.actionID)
  const mergeSubmitted = review.autoMergeEnabled === true || !!submitted
  return projection.parse({ ...delivery, review: { ...review, mergeSubmitted } })
}
