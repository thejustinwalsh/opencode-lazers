import type { CodeReviewIntegrationTarget } from "../../code-review/integrations/contract.ts"
import { gitRun, isAncestorAsync, isObjectID } from "./git.ts"

export function localTargetRef(branch: string): string {
  return `refs/heads/${branch}`
}

export async function resolveLocalTargetHead(directory: string, branch: string): Promise<string> {
  const valid = await gitRun(directory, ["check-ref-format", "--branch", branch])
  if (valid.code !== 0) throw new Error(`Invalid integration target branch: ${branch}`)

  const result = await gitRun(directory, [
    "rev-parse",
    "--verify",
    `${localTargetRef(branch)}^{commit}`,
  ])
  if (result.code !== 0 || !isObjectID(result.stdout))
    throw new Error(`Integration target branch is unavailable: ${branch}`)
  return result.stdout
}

/** The target's current head, proven to still contain the base it was selected on. */
export async function containedTargetHead(
  directory: string,
  target: Pick<CodeReviewIntegrationTarget, "branch" | "baseRevision">,
): Promise<string> {
  const head = await resolveLocalTargetHead(directory, target.branch)
  if (!(await isAncestorAsync(directory, target.baseRevision, head)))
    throw new Error(
      `Integration target branch ${target.branch} no longer contains its selected base ${target.baseRevision.slice(0, 8)}`,
    )
  return head
}
