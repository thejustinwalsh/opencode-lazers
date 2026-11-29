import type { StoredIntegrationTarget } from "../../code-review/integrations/target-store.ts"
import type { IntegrationDecision } from "../prerequisite-proof.ts"
import { canonicalProjectWorktreePath } from "../workspace-location.ts"
import { resolveLocalTargetHead } from "../integration/target-ref.ts"
import type { PlanInput } from "../schema.ts"
import type { PlanWorkspaceObservation } from "./binding.ts"

type DispatchSourceInput = {
  input: ReturnType<typeof PlanInput.parse>
  attemptID: string
  worktreeRoot: string
  projectID: string
  home: PlanWorkspaceObservation
  selectedTarget: StoredIntegrationTarget | undefined
  taskPrerequisites: readonly string[]
  previousBase: string | undefined
  dependencySource(): Promise<string>
  verifyTaskDependencies(baseline: string): Promise<IntegrationDecision>
}

async function currentSelectedTargetHead(input: DispatchSourceInput): Promise<string | undefined> {
  const target = input.selectedTarget?.target
  if (!target) return undefined
  if (target.projectID !== input.projectID)
    throw new Error("The task's integration target belongs to another project.")
  if (input.input.workspaceMode === "shared" && input.home.branch !== target.branch)
    throw new Error(
      "The shared plan home is not checked out on its selected integration target branch.",
    )

  const head = await resolveLocalTargetHead(input.home.directory, target.branch)
  if (head !== input.selectedTarget!.observedHead)
    throw new Error(
      "The selected integration target advanced; explicitly reconcile its observed head before dispatch.",
    )
  if (input.input.workspaceMode === "shared" && head !== input.home.head)
    throw new Error(
      "The saved plan home is stale relative to its selected target; refresh that worktree before dispatch.",
    )
  return head
}

async function sourceBaseline(
  input: DispatchSourceInput,
  targetHead: string | undefined,
): Promise<string> {
  if (input.previousBase) return input.previousBase
  if (input.taskPrerequisites.length) return input.dependencySource()
  const selectedTarget = input.selectedTarget
  if (
    selectedTarget &&
    (input.input.workspaceMode === "isolated" || input.home.branch === selectedTarget.target.branch)
  )
    return targetHead!
  if (input.input.home?.sourceMode === "explicit-baseline") return input.input.baseCommit
  if (!selectedTarget) return input.home.head
  throw new Error(
    "The shared plan home is not checked out on its selected integration target branch.",
  )
}

async function verifyPrerequisiteBaseline(input: DispatchSourceInput, base: string): Promise<void> {
  if (!input.taskPrerequisites.length) return
  const proof = await input.verifyTaskDependencies(base)
  if (proof.status !== "ready") throw new Error(proof.reason)
  if (proof.baseline !== base) throw new Error("The prerequisite baseline changed before dispatch")
}

function executionWorkspace(input: DispatchSourceInput): string {
  return input.input.workspaceMode === "shared"
    ? input.home.directory
    : canonicalProjectWorktreePath(input.worktreeRoot, input.attemptID)
}

/** Resolve the reviewed source and execution checkout for one admitted task attempt. */
export async function resolveDispatchSource(input: DispatchSourceInput): Promise<{
  base: string
  workspace: string
}> {
  const targetHead = await currentSelectedTargetHead(input)
  const base = await sourceBaseline(input, targetHead)
  if (!base) throw new Error("No valid source baseline is available for this attempt")
  await verifyPrerequisiteBaseline(input, base)
  return { base, workspace: executionWorkspace(input) }
}
