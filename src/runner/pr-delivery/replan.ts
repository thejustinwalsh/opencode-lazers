import type { TaskRepository } from "../../storage.ts"
import {
  CodeReviewIntegrationTargetStore,
  type IntegrationTargetBaseReplan,
} from "../../code-review/integrations/target-store.ts"
import { PrDeliveryStore } from "./store.ts"

export type ReplanTaskPRInput = IntegrationTargetBaseReplan

export function replanTaskPR(
  repository: TaskRepository,
  input: ReplanTaskPRInput,
  now = Date.now(),
): void {
  const targets = new CodeReviewIntegrationTargetStore(repository)
  const deliveries = new PrDeliveryStore(repository)
  repository.atomic((db) => {
    targets.replanBaseIn(db, { ...input, now })
    deliveries.replanIn(db, repository.projectDirectory, { ...input, now })
  })
}
