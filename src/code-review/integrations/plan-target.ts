import type { TaskRepository } from "../../storage.ts"
import { readTaskPrDeliveryIn } from "./task-delivery.ts"
import { readStackTaskIn } from "../../runner/stack-watch/store.ts"
import type { RunnerStore } from "../../runner/store.ts"
import { CodeReviewIntegrationTargetStore } from "./target-store.ts"

/** Resolve the same plan membership authority used by plan comparison resolution. */
export function planIntegrationTarget(
  repository: TaskRepository,
  runner: RunnerStore,
  projectID: string,
  taskID: string,
  planID: string,
) {
  if (!repository.get(taskID) || !runner.plan(planID))
    throw new Error("Task or plan is unavailable in this project")
  const nodes = runner.nodes(planID)
  if (!nodes.some((node) => node.task_id === taskID))
    throw new Error("Task is not a member of the selected plan")
  const targets = new CodeReviewIntegrationTargetStore(repository)
  const found = nodes.flatMap((node) => {
    const target = targets.targetForTask(node.task_id)?.target
    return target ? [target] : []
  })
  const unique = [...new Map(found.map((target) => [target.id, target])).values()]
  if (unique.length > 1)
    throw new Error(
      "Plan tasks resolve to different integration targets; compare each target separately",
    )
  if (unique[0] && unique[0].projectID !== projectID)
    throw new Error("Plan target belongs to a different project")
  const target = unique[0]
  if (!target?.pullRequest) return target ?? null
  return repository.read((db) => {
    const delivery = readTaskPrDeliveryIn(db, repository.projectDirectory, target.id)
    const stack = readStackTaskIn(db, repository.projectDirectory, target.id)
    return { ...target, ...(delivery && { delivery }), ...(stack && { stack }) }
  })
}
