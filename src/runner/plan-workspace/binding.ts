import { realpathSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { isAbsolute, resolve } from "node:path"
import { gitAsync } from "../artifacts.ts"
import { PLAN_WORKSPACE_COMMIT_ID as COMMIT_ID, PlanWorkspaceBindingSchema } from "./contract.ts"
import type { PlanWorkspaceBinding } from "./contract.ts"
export { PlanWorkspaceBindingSchema } from "./contract.ts"
export type { PlanWorkspaceBinding } from "./contract.ts"

type CreatorSession = {
  id: string
  projectID: string
  directory: string
  archived: boolean
}

export type PlanWorkspaceObservation = {
  directory: string
  branch: string | null
  head: string
}

export type PlanWorkspaceGit = (directory: string, args: string[]) => Promise<string>

async function checkoutRoot(directory: string, git: PlanWorkspaceGit): Promise<string> {
  return realpath(await git(directory, ["rev-parse", "--show-toplevel"]))
}

async function commonGitDirectory(directory: string, git: PlanWorkspaceGit): Promise<string> {
  return realpath(await git(directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))
}

async function sameRepository(
  directory: string,
  canonicalDirectory: string,
  git: PlanWorkspaceGit,
): Promise<boolean> {
  const [left, right] = await Promise.all([
    commonGitDirectory(directory, git),
    commonGitDirectory(canonicalDirectory, git),
  ])
  return left === right
}

/** Capture only a live, same-project native session's actual Git worktree. */
export async function capturePlanWorkspace(
  session: CreatorSession | null | undefined,
  projectID: string,
  canonicalDirectory: string,
  git: PlanWorkspaceGit = gitAsync,
): Promise<{ binding: PlanWorkspaceBinding; observation: PlanWorkspaceObservation }> {
  if (
    !session ||
    session.archived ||
    session.projectID !== projectID ||
    !isAbsolute(session.directory)
  )
    throw new Error("Plan submission requires a live same-project creator session")

  return captureCheckoutWorkspace(
    session.directory,
    canonicalDirectory,
    { creatorSessionID: session.id },
    git,
  )
}

/** Validate a checkout independently of the liveness or location of any session. */
export async function captureCheckoutWorkspace(
  path: string,
  canonicalDirectory: string,
  attribution: { creatorSessionID: string } | { origin: "operator" },
  git: PlanWorkspaceGit = gitAsync,
): Promise<{ binding: PlanWorkspaceBinding; observation: PlanWorkspaceObservation }> {
  if (!isAbsolute(path)) throw new Error("A plan checkout must be an absolute path")
  let directory: string
  let branch: string | null
  let head: string
  try {
    directory = await checkoutRoot(path, git)
    if (!(await sameRepository(directory, canonicalDirectory, git)))
      throw new Error("creator workspace belongs to another Git repository")
    const currentBranch = await git(directory, ["branch", "--show-current"])
    branch = currentBranch || null
    head = await git(directory, ["rev-parse", "--verify", "HEAD^{commit}"])
  } catch (error) {
    throw new Error(
      `Could not validate the creator workspace for plan submission: ${errorMessage(error)}`,
      { cause: error },
    )
  }
  if (!COMMIT_ID.test(head)) throw new Error("The creator workspace has no valid committed HEAD")

  const binding = PlanWorkspaceBindingSchema.parse({
    directory,
    branch,
    sourceHead: head,
    sourceMode: "home-head",
    ...attribution,
  })
  return { binding, observation: { directory, branch, head } }
}

/** Validate a saved home before creating new work; never recreate or fall back from it. */
export async function observePlanWorkspace(
  canonicalDirectory: string,
  binding: PlanWorkspaceBinding | undefined,
  git: PlanWorkspaceGit = gitAsync,
): Promise<PlanWorkspaceObservation> {
  if (!binding) {
    try {
      // Legacy plans keep the canonical project directory as recorded, so continuations, sessions
      // and attempt paths saved under a symlinked spelling still match after the upgrade.
      const directory = canonicalDirectory
      const branch = (await git(directory, ["branch", "--show-current"])) || null
      const head = await git(directory, ["rev-parse", "--verify", "HEAD^{commit}"])
      if (!COMMIT_ID.test(head)) throw new Error("HEAD is not a commit")
      return { directory, branch, head }
    } catch (error) {
      throw new Error(`The canonical project checkout is unavailable: ${errorMessage(error)}`, {
        cause: error,
      })
    }
  }

  const saved = PlanWorkspaceBindingSchema.parse(binding)
  try {
    const directory = await checkoutRoot(saved.directory, git)
    if (resolve(directory) !== resolve(saved.directory))
      throw new Error("the saved path no longer names the worktree root")
    if (!(await sameRepository(directory, canonicalDirectory, git)))
      throw new Error("the saved worktree belongs to another repository")
    const currentBranch = (await git(directory, ["branch", "--show-current"])) || null
    if (currentBranch !== saved.branch)
      throw new Error(
        `the saved worktree is on ${currentBranch ?? "a detached HEAD"}, expected ${saved.branch ?? "a detached HEAD"}`,
      )
    const head = await git(directory, ["rev-parse", "--verify", "HEAD^{commit}"])
    if (!COMMIT_ID.test(head)) throw new Error("the saved worktree HEAD is not a commit")
    return { directory, branch: currentBranch, head }
  } catch (error) {
    throw new Error(
      `Saved plan home ${saved.directory} is unavailable or mismatched (${errorMessage(error)}). Restore that worktree on its recorded branch or cancel and replan; LAZERS will not recreate it.`,
      { cause: error },
    )
  }
}

export function planWorkspaceDirectory(
  binding: PlanWorkspaceBinding | undefined,
  canonicalDirectory: string,
): string {
  return binding?.directory ?? canonicalDirectory
}

export function planWorkspaceKey(
  binding: PlanWorkspaceBinding | undefined,
  canonicalDirectory: string,
): string {
  return physicalWorkspaceKey(planWorkspaceDirectory(binding, canonicalDirectory))
}

/** Lexical aliases of one existing checkout share the same resource identity. */
export function physicalWorkspaceKey(directory: string): string {
  try {
    return realpathSync(directory)
  } catch {
    return resolve(directory)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
