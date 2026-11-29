import type { StoredIntegrationTarget } from "../../code-review/integrations/target-store.ts"
import type { IntegrationDecision } from "../prerequisite-proof.ts"
import { canonicalProjectWorktreePath } from "../workspace-location.ts"
import { containedTargetHead } from "../integration/target-ref.ts"
import type { PlanInput } from "../schema.ts"
import type { PlanWorkspaceObservation } from "./binding.ts"

type DispatchSourceInput = {
  input: ReturnType<typeof PlanInput.parse>
  attemptID: string
  worktreeRoot: string
  projectID: string
  /** The validated home of a shared plan; an isolated plan needs none. */
  home: PlanWorkspaceObservation | undefined
  selectedTarget: StoredIntegrationTarget | undefined
  taskPrerequisites: readonly string[]
  previousBase: string | undefined
  dependencySource(): Promise<string>
  verifyTaskDependencies(baseline: string): Promise<IntegrationDecision>
}

/** The selected target's current head, while it still contains the base it was selected on. */
async function selectedTargetHead(input: DispatchSourceInput): Promise<string | undefined> {
  const target = input.selectedTarget?.target
  if (!target) return undefined
  if (target.projectID !== input.projectID)
    throw new Error("The task's integration target belongs to another project.")
  if (input.home && input.home.branch !== target.branch)
    throw new Error(
      "The shared plan home is not checked out on its selected integration target branch.",
    )
  return containedTargetHead(input.worktreeRoot, target)
}

/**
 * Work starts at the base the plan was submitted with. A previous attempt, landed prerequisites and
 * a selected target supply newer reviewed source; a shared attempt starts at its checkout, unless
 * the plan pinned an earlier baseline.
 */
async function sourceBaseline(
  input: DispatchSourceInput,
  targetHead: string | undefined,
): Promise<string> {
  if (input.previousBase) return input.previousBase
  if (input.taskPrerequisites.length) return input.dependencySource()
  if (targetHead) return targetHead
  if (!input.home || input.input.home?.sourceMode === "explicit-baseline")
    return input.input.baseCommit
  return input.home.head
}

async function verifyPrerequisiteBaseline(input: DispatchSourceInput, base: string): Promise<void> {
  if (!input.taskPrerequisites.length) return
  const proof = await input.verifyTaskDependencies(base)
  if (proof.status !== "ready") throw new Error(proof.reason)
  if (proof.baseline !== base) throw new Error("The prerequisite baseline changed before dispatch")
}

/** Resolve the reviewed source and execution checkout for one admitted task attempt. */
export async function resolveDispatchSource(input: DispatchSourceInput): Promise<{
  base: string
  workspace: string
}> {
  const targetHead = await selectedTargetHead(input)
  const base = await sourceBaseline(input, targetHead)
  if (!base) throw new Error("No valid source baseline is available for this attempt")
  await verifyPrerequisiteBaseline(input, base)
  return {
    base,
    workspace:
      input.home?.directory ?? canonicalProjectWorktreePath(input.worktreeRoot, input.attemptID),
  }
}
