import { gitAsync, signingArguments } from "./artifacts.ts"
import { validateConventionalCommitMessage } from "./commit-message.ts"

async function refCommit(directory: string, ref: string): Promise<string | undefined> {
  try {
    return await gitAsync(directory, ["rev-parse", "--verify", `${ref}^{commit}`])
  } catch {
    return undefined
  }
}

async function commitShape(directory: string, commit: string) {
  const output = await gitAsync(directory, ["show", "-s", "--format=%T%n%P", commit])
  const [tree, parents = ""] = output.split("\n", 2)
  if (!tree) throw new Error(`Commit ${commit} has no tree`)
  return { tree, parents: parents.split(/\s+/).filter(Boolean) }
}

export function finalHandoffRef(handoffID: string) {
  return `refs/lazers/runner/${Buffer.from(handoffID).toString("hex")}/final`
}

export type FinalizeCommitInput = {
  directory: string
  handoffID: string
  sourceParent: string
  checkedCommit: string
  message: string
}

/**
 * Create the reviewed commit without touching the source checkout's index or worktree.
 * A private ref is the idempotency record. Git's expected-old OID makes concurrent finalizers
 * converge on the first commit, including when signing produces different OIDs.
 */
export async function finalizeCommit(
  input: FinalizeCommitInput,
): Promise<{ commit: string; ref: string }> {
  const { directory, sourceParent } = input
  const ref = finalHandoffRef(input.handoffID)
  const [candidate, source] = await Promise.all([
    commitShape(directory, input.checkedCommit),
    commitShape(directory, sourceParent),
  ])
  const clean = candidate.tree === source.tree
  async function recordedWinner() {
    const existing = await refCommit(directory, ref)
    if (!existing) return
    if (clean && existing === sourceParent) return { commit: existing, ref }
    const shape = await commitShape(directory, existing)
    if (clean || shape.tree !== candidate.tree || shape.parents.join(" ") !== sourceParent)
      throw new Error("The recorded final commit does not match the checked tree and source parent")
    return { commit: existing, ref }
  }
  const recorded = await recordedWinner()
  if (recorded) return recorded
  const commit = clean
    ? sourceParent
    : await gitAsync(
        directory,
        ["commit-tree", ...(await signingArguments(directory)), candidate.tree, "-p", sourceParent],
        validateConventionalCommitMessage(input.message),
      )
  try {
    await gitAsync(directory, ["update-ref", ref, commit, "0".repeat(commit.length)])
    return { commit, ref }
  } catch (error) {
    const winner = await recordedWinner()
    if (winner) return winner
    throw error
  }
}
