import { readReviewWatchIn } from "../../runner/pr-delivery/review-watch.ts"
import type { Database } from "bun:sqlite"
import { readPrDeliveryIn } from "../../runner/pr-delivery/store.ts"
import { TaskPrDeliverySchema } from "./contract.ts"

const projection = TaskPrDeliverySchema.strip()

export function readTaskPrDeliveryIn(db: Database, project: string, targetID: string) {
  const delivery = readPrDeliveryIn(db, project, targetID)
  return delivery
    ? projection.parse({ ...delivery, review: readReviewWatchIn(db, project, targetID) })
    : undefined
}
