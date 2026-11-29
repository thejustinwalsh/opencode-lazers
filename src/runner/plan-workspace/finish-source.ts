import type { StoredIntegrationTarget } from "../../code-review/integrations/target-store.ts"
import { gitAsync } from "../artifacts.ts"
import { resolveLocalTargetHead } from "../integration/target-ref.ts"
import type { PlanWorkspaceObservation } from "./binding.ts"

export type PlanFinishSource =
  | { status: "ready"; base: string }
  | { status: "different-targets" }
  | { status: "target-unavailable"; reason: string }

/** Select and freshly prove the source used to combine accepted task artifacts. */
export async function resolvePlanFinishSource(input: {
  home: PlanWorkspaceObservation
  projectID: string
  sourceMode: "home-head" | "explicit-baseline" | undefined
  baseCommit: string
  targets: readonly StoredIntegrationTarget[]
}): Promise<PlanFinishSource> {
  const distinctTargets = [
    ...new Map(input.targets.map((target) => [target.target.id, target])).values(),
  ]
  if (distinctTargets.length > 1) return { status: "different-targets" }
  const selectedTarget = distinctTargets[0]
  if (!selectedTarget)
    return {
      status: "ready",
      base: input.sourceMode === "explicit-baseline" ? input.baseCommit : input.home.head,
    }

  try {
    if (selectedTarget.target.projectID !== input.projectID)
      throw new Error("The selected integration target belongs to another project.")
    const base = await resolveLocalTargetHead(input.home.directory, selectedTarget.target.branch)
    await gitAsync(input.home.directory, [
      "merge-base",
      "--is-ancestor",
      selectedTarget.target.baseRevision,
      base,
    ])
    return { status: "ready", base }
  } catch (error) {
    return {
      status: "target-unavailable",
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}
