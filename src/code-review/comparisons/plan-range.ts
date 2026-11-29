import type { TaskRepository } from "../../storage.ts"
import type { PlanInput } from "../../runner/schema.ts"
import type { NodeRow } from "../../runner/store.ts"
import { observePlanWorkspace } from "../../runner/plan-workspace/binding.ts"
import { resolveLocalTargetHead } from "../../runner/integration/target-ref.ts"
import { CodeReviewIntegrationTargetStore } from "../integrations/target-store.ts"
import { commitIsAncestor } from "./git.ts"

/** Resolve the currently proved plan comparison range and the home used to read its files. */
export async function resolvePlanComparisonRange(
  repository: TaskRepository,
  body: ReturnType<typeof PlanInput.parse>,
  nodes: readonly NodeRow[],
  signal: AbortSignal,
): Promise<{ directory: string; base: string; head: string }> {
  const home = await observePlanWorkspace(repository.projectDirectory, body.home)
  const targetStore = new CodeReviewIntegrationTargetStore(repository)
  const targets = nodes.flatMap((node) => {
    const selected = targetStore.targetForTask(node.task_id)
    return selected ? [selected] : []
  })
  const uniqueTargets = [
    ...new Map(targets.map((selected) => [selected.target.id, selected])).values(),
  ]
  if (uniqueTargets.length > 1)
    throw new Error(
      "Plan tasks resolve to different integration targets; compare each target separately",
    )
  const selectedTarget = uniqueTargets[0]
  const base = selectedTarget
    ? selectedTarget.target.baseRevision
    : ((body.home?.sourceMode === "explicit-baseline" ? body.baseCommit : body.home?.sourceHead) ??
      body.baseCommit)
  const head = selectedTarget
    ? await resolveLocalTargetHead(home.directory, selectedTarget.target.branch)
    : home.head
  if (!(await commitIsAncestor(home.directory, base, head, signal)))
    throw new Error("The selected plan-home baseline is not an ancestor of its current target head")
  return { directory: home.directory, base, head }
}
