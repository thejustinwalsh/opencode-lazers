import type { StoredIntegrationTarget } from "../../code-review/integrations/target-store.ts"
import { containedTargetHead } from "../integration/target-ref.ts"

export type PlanFinishSource =
  { status: "ready"; base: string } | { status: "target-unavailable"; reason: string }

/**
 * The source the accepted task artifacts are combined on: the one selected target's current head,
 * otherwise the plan's submitted base. Tasks that land on different targets are still combined, on
 * the base they share.
 */
export async function resolvePlanFinishSource(input: {
  directory: string
  projectID: string
  baseCommit: string
  targets: readonly StoredIntegrationTarget[]
}): Promise<PlanFinishSource> {
  const distinct = [...new Map(input.targets.map((item) => [item.target.id, item.target])).values()]
  const [target] = distinct
  if (!target || distinct.length > 1) return { status: "ready", base: input.baseCommit }
  try {
    if (target.projectID !== input.projectID)
      throw new Error("The selected integration target belongs to another project.")
    return { status: "ready", base: await containedTargetHead(input.directory, target) }
  } catch (error) {
    return {
      status: "target-unavailable",
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}
