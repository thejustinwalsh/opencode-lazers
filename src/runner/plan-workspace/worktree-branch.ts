import { gitAsync } from "../artifacts.ts"

/** Finalize the existing worktree effect. Never reset or adopt a pre-existing destination ref. */
export async function finishWorktreeBranch(
  directory: string,
  base: string,
  branchName: string | undefined,
  mayMutate: () => boolean,
) {
  if (!branchName) return
  if (!/^lazers\/task-[a-f0-9-]+-[a-f0-9-]+$/.test(branchName))
    throw new Error("Invalid task execution branch")
  await gitAsync(directory, ["check-ref-format", `refs/heads/${branchName}`])
  if ((await gitAsync(directory, ["rev-parse", "HEAD"])) !== base)
    throw new Error("The execution branch's worktree no longer holds its admitted base")
  const current = await gitAsync(directory, ["branch", "--show-current"])
  if (current && current !== branchName)
    throw new Error("The reserved worktree is on another branch; it was preserved")
  if (await gitAsync(directory, ["status", "--porcelain", "--untracked-files=all"]))
    throw new Error("The reserved worktree holds changes; it was preserved")
  if (current === branchName) return // The branch switch committed before its receipt was lost.
  const existing = await gitAsync(directory, [
    "for-each-ref",
    "--format=%(refname)",
    `refs/heads/${branchName}`,
  ])
  if (existing.split(/\r?\n/).includes(`refs/heads/${branchName}`))
    throw new Error(
      "The execution branch already exists outside its reserved worktree; it was preserved",
    )
  if (!mayMutate()) throw new Error("The task no longer owns branch creation")
  await gitAsync(directory, ["switch", "--no-track", "-c", branchName, base])
  if (
    (await gitAsync(directory, ["rev-parse", "HEAD"])) !== base ||
    (await gitAsync(directory, ["branch", "--show-current"])) !== branchName
  )
    throw new Error("Could not confirm the admitted execution branch")
}
