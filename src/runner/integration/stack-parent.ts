import type { PlanInput } from "../schema.ts"

export function reviewedParentForTask(
  plan: Pick<PlanInput, "dependencies" | "nodes">,
  taskID: string,
) {
  return (
    plan.nodes.find((node) => node.taskID === taskID)?.reviewedParentTaskID ??
    plan.dependencies.find((edge) => edge.reviewedParent && edge.successor === taskID)?.prerequisite
  )
}
