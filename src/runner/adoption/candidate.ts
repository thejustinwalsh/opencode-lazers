import { realpath } from "node:fs/promises"
import { isAbsolute, relative, sep } from "node:path"
import { gitAsync } from "../artifacts.ts"
import { canonicalProjectWorktreeParent, samePhysicalWorkspace } from "../workspace-location.ts"

export type AdoptionCandidateObservation = {
  directory: string
  branch: string
  commit: string
  tree: string
  index: string
}

type ObserveAdoptionCandidateInput = {
  directory: string
  projectDirectory: string
  planWorkspace: string
  attemptWorkspace: string
  targetBranch: string
  descendantCommit: string
  expectedTree?: string
  expectedIndex?: string
  nativeWorktrees?: readonly string[]
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return Boolean(path && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

async function commonGitDirectory(directory: string): Promise<string> {
  return realpath(
    await gitAsync(directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  )
}

async function nativeCandidateDirectory(input: ObserveAdoptionCandidateInput): Promise<string> {
  if (!isAbsolute(input.directory))
    throw new Error("Native adoption candidate must be an absolute checkout path")
  let requested: string
  let directory: string
  try {
    requested = await realpath(input.directory)
    directory = await realpath(await gitAsync(requested, ["rev-parse", "--show-toplevel"]))
  } catch (error) {
    throw new Error(`Could not validate native adoption candidate checkout: ${message(error)}`, {
      cause: error,
    })
  }
  if (directory !== requested)
    throw new Error("Native adoption candidate must name the checkout root")

  const projectDirectory = await realpath(input.projectDirectory)
  const [candidateCommon, projectCommon] = await Promise.all([
    commonGitDirectory(directory),
    commonGitDirectory(projectDirectory),
  ])
  if (candidateCommon !== projectCommon)
    throw new Error("Candidate checkout belongs to another Git repository")

  const parent = canonicalProjectWorktreeParent(projectDirectory)
  if (
    !inside(parent, directory) ||
    samePhysicalWorkspace(directory, projectDirectory) ||
    samePhysicalWorkspace(directory, input.planWorkspace) ||
    samePhysicalWorkspace(directory, input.attemptWorkspace)
  )
    throw new Error(
      "Native adoption candidate must be an isolated checkout under the project worktree parent",
    )

  const registered = await Promise.all(
    (input.nativeWorktrees ?? []).map(async (path) => {
      try {
        return await realpath(path)
      } catch {
        return undefined
      }
    }),
  )
  if (!registered.includes(directory))
    throw new Error("Candidate checkout is not a registered native worktree")
  return directory
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Capture a clean home candidate or validate an explicitly supplied native isolated candidate. */
export async function observeAdoptionCandidate(
  input: ObserveAdoptionCandidateInput,
): Promise<AdoptionCandidateObservation> {
  const directory =
    input.nativeWorktrees === undefined ? input.directory : await nativeCandidateDirectory(input)
  const [branch, commit, tree, status, unmerged] = await Promise.all([
    gitAsync(directory, ["branch", "--show-current"]),
    gitAsync(directory, ["rev-parse", "--verify", "HEAD^{commit}"]),
    gitAsync(directory, ["rev-parse", "--verify", "HEAD^{tree}"]),
    gitAsync(directory, ["status", "--porcelain", "--untracked-files=all"]),
    gitAsync(directory, ["ls-files", "-u", "-z"]),
  ])
  if (status || unmerged) throw new Error("Dirty or unmerged candidate checkout cannot be adopted")
  if (branch !== input.targetBranch || commit !== input.descendantCommit)
    throw new Error("Reviewed descendant must be the exact current HEAD of targetBranch")
  const index = await gitAsync(directory, ["write-tree"])
  if (
    index !== tree ||
    (input.expectedTree !== undefined && tree !== input.expectedTree) ||
    (input.expectedIndex !== undefined && index !== input.expectedIndex)
  )
    throw new Error("Candidate or index no longer matches the reviewed adoption inputs")
  return { directory, branch, commit, tree, index }
}

/** Validate an already-canonical native binding after a held check or before publication. */
export async function reobserveAdoptionCandidate(
  input: Omit<ObserveAdoptionCandidateInput, "nativeWorktrees"> & {
    nativeWorktrees?: readonly string[]
    expectedDirectory?: string
  },
): Promise<AdoptionCandidateObservation> {
  const observation = await observeAdoptionCandidate(input)
  if (input.expectedDirectory !== undefined && observation.directory !== input.expectedDirectory)
    throw new Error("Candidate checkout no longer matches its persisted canonical binding")
  return observation
}

export function sameAdoptionCandidate(
  observation: AdoptionCandidateObservation,
  input: {
    directory: string
    branch: string
    commit: string
    tree: string
    index: string
  },
): boolean {
  return (
    observation.directory === input.directory &&
    observation.branch === input.branch &&
    observation.commit === input.commit &&
    observation.tree === input.tree &&
    observation.index === input.index
  )
}
