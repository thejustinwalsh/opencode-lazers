import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative, resolve, sep } from "node:path"
import {
  changedPaths,
  commitIsAncestor,
  gitAsync,
  signingArguments,
  worktreeDirtyPaths,
} from "./artifacts.ts"
import { isConventionalCommitMessage } from "./commit-message.ts"

export type CommitSelectionInput = {
  directory: string
  /** Paths from the checkout to include in the candidate. Only explicit paths are included. */
  commitPaths?: readonly string[]
  /** Paths intentionally left in the checkout for a later role. */
  leaveUncommittedPaths?: readonly string[]
  /** Final Conventional Commit message for selected changes. */
  commitMessage?: string
  /** Required when a selected path has both staged and unstaged content. */
  stagingPolicy?: "worktree"
  parent?: string
}

export type CommitSelectionInspection = {
  parent: string
  changedPaths: string[]
  commitPaths: string[]
  leaveUncommittedPaths: string[]
  unaccountedPaths: string[]
}

export type SelectedCommit = CommitSelectionInspection & {
  status: "clean" | "committed"
  commit: string
  tree: string
  message?: string
}

export type CurrentSelection = {
  current: boolean
  parentUnchanged: boolean
  selectedChanged: boolean
  changedPaths: string[]
  unaccountedPaths: string[]
}

const PRIVATE_MESSAGE = "chore(lazers): prepare task candidate"

export class CommitSelectionError extends Error {
  constructor(
    message: string,
    readonly paths: readonly string[] = [],
  ) {
    const detail = paths.length ? `: ${paths.join(", ")}` : ""
    super(`${message}${detail}`)
    this.name = "CommitSelectionError"
  }
}

function normalizePath(directory: string, path: string): string {
  if (!path || path.includes("\0"))
    throw new CommitSelectionError("Commit path is empty or invalid", [path])
  const root = resolve(directory)
  const candidate = resolve(root, path)
  const relativePath = relative(root, candidate).split(sep).join("/")
  if (!relativePath || relativePath === ".." || relativePath.startsWith("../"))
    throw new CommitSelectionError(`Commit path escapes the checkout: ${path}`, [path])
  return relativePath
}

function uniquePaths(directory: string, paths: readonly string[] | undefined): string[] {
  return [...new Set((paths ?? []).map((path) => normalizePath(directory, path)))].sort()
}

async function mixedStagingPaths(directory: string): Promise<string[]> {
  const [worktree, index] = await Promise.all([
    gitAsync(directory, ["diff", "--name-only", "--no-renames", "-z"]),
    gitAsync(directory, ["diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD"]),
  ])
  const unstaged = new Set(worktree.split("\0").filter(Boolean))
  return index
    .split("\0")
    .filter((path) => path && unstaged.has(path))
    .sort()
}

/** Read the checkout without changing its index or working tree. */
export async function inspectCommitSelection(
  input: Omit<CommitSelectionInput, "commitMessage">,
): Promise<CommitSelectionInspection> {
  const parent = input.parent ?? (await gitAsync(input.directory, ["rev-parse", "HEAD"]))
  const changed = await changedPaths(input.directory, parent)
  const changedSet = new Set(changed)
  const leave = uniquePaths(input.directory, input.leaveUncommittedPaths)
  if (
    changed.length > 0 &&
    input.commitPaths === undefined &&
    input.leaveUncommittedPaths === undefined
  )
    throw new CommitSelectionError(
      "Account for workspace changes with commitPaths or leaveUncommittedPaths",
      changed,
    )
  const requested =
    input.commitPaths === undefined ? [] : uniquePaths(input.directory, input.commitPaths)
  const requestedSet = new Set(requested)
  const leaveSet = new Set(leave)
  const unknown = [...requestedSet, ...leaveSet].filter((path) => !changedSet.has(path))
  if (unknown.length)
    throw new CommitSelectionError(
      "Commit selection names paths without workspace changes",
      unknown,
    )
  const overlap = requested.filter((path) => leaveSet.has(path))
  if (overlap.length)
    throw new CommitSelectionError("A path cannot be both committed and left uncommitted", overlap)
  const unaccountedPaths = changed.filter((path) => !requestedSet.has(path) && !leaveSet.has(path))
  const mixedSelected = (await mixedStagingPaths(input.directory)).filter((path) =>
    requestedSet.has(path),
  )
  if (mixedSelected.length && input.stagingPolicy !== "worktree")
    throw new CommitSelectionError(
      "Selected paths contain both staged and unstaged edits; resolve them or set stagingPolicy to worktree",
      mixedSelected,
    )
  return {
    parent,
    changedPaths: changed,
    commitPaths: requested,
    leaveUncommittedPaths: leave,
    unaccountedPaths,
  }
}

/**
 * Build an immutable candidate from selected worktree paths with a private index.
 * The caller's index, staged changes, untracked files and working tree are never changed.
 */
export async function snapshotSelectedCommit(input: CommitSelectionInput): Promise<SelectedCommit> {
  const inspection = await inspectCommitSelection(input)
  if (inspection.unaccountedPaths.length)
    throw new CommitSelectionError(
      "Resolve every workspace change by committing it or attesting that it stays uncommitted",
      inspection.unaccountedPaths,
    )
  if (inspection.commitPaths.length === 0)
    return {
      ...inspection,
      status: "clean",
      commit: inspection.parent,
      tree: await gitAsync(input.directory, ["rev-parse", `${inspection.parent}^{tree}`]),
    }
  if (!input.commitMessage || !isConventionalCommitMessage(input.commitMessage))
    throw new CommitSelectionError(
      "A selected candidate requires a Conventional Commit message",
      inspection.commitPaths,
    )
  const indexDirectory = await mkdtemp(join(tmpdir(), "lazers-selected-index-"))
  const indexPath = join(indexDirectory, "index")
  const environment = { GIT_INDEX_FILE: indexPath }
  try {
    await gitAsync(input.directory, ["read-tree", inspection.parent], undefined, environment)
    await gitAsync(
      input.directory,
      ["add", "--all", "--", ...literalPathspecs(inspection.commitPaths)],
      undefined,
      environment,
    )
    const tree = await gitAsync(input.directory, ["write-tree"], undefined, environment)
    const selectedPaths = new Set(inspection.commitPaths)
    const captured = await candidatePaths(input.directory, inspection.parent, tree)
    const extra = captured.filter((path) => !selectedPaths.has(path))
    if (extra.length)
      throw new CommitSelectionError("Selection also contains unapproved paths", extra)
    const args = [
      "commit-tree",
      ...(await signingArguments(input.directory)),
      tree,
      "-p",
      inspection.parent,
    ]
    const commit = await gitAsync(input.directory, args, `${PRIVATE_MESSAGE}\n`)
    return {
      ...inspection,
      status: "committed",
      commit,
      tree,
      ...(input.commitMessage ? { message: input.commitMessage.trim() } : {}),
    }
  } finally {
    await rm(indexDirectory, { recursive: true, force: true })
  }
}

/**
 * Select work the bound worker already committed after dispatch or the Architect's return. Reuse the current
 * candidate only when its committed path changes are fully named by the worker. If unrelated
 * commits moved the checkout, leave them in place and return recovery guidance to the worker.
 */
export async function snapshotBoundSelection(
  input: CommitSelectionInput & { attemptBase: string; sharedReturnBase?: string },
): Promise<SelectedCommit> {
  const requested = uniquePaths(input.directory, input.commitPaths)
  const leave = uniquePaths(input.directory, input.leaveUncommittedPaths)
  const overlap = requested.filter((path) => leave.includes(path))
  if (overlap.length)
    throw new CommitSelectionError("A path cannot be both committed and left uncommitted", overlap)
  const head = input.parent ?? (await gitAsync(input.directory, ["rev-parse", "HEAD"]))
  if (requested.length === 0 && !input.sharedReturnBase)
    return snapshotSelectedCommit({ ...input, parent: head })

  const recovery = (reason: string) =>
    new CommitSelectionError(
      `${reason} The workspace candidate was preserved. Inspect the current HEAD against this attempt's assigned base. Retry this completion tool with commitPaths for task-owned committed or dirty paths and leaveUncommittedPaths for workspace-owned dirt; if unrelated commits moved the checkout, ask the Architect to resolve or replan this attempt. Do not reset or cherry-pick commits.`,
      requested,
    )
  let based: boolean
  try {
    based = await commitIsAncestor(input.directory, input.attemptBase, head)
  } catch {
    throw recovery("The assigned base or current candidate could not be verified.")
  }
  if (!based) throw recovery("The current HEAD has diverged from the assigned attempt base.")

  const selectionBase = input.sharedReturnBase ?? input.attemptBase
  const returned = selectionBase !== input.attemptBase
  if (returned && !(await commitIsAncestor(input.directory, selectionBase, head)))
    throw recovery("The current HEAD has diverged from the shared checkout at return.")
  const committed = await candidatePaths(input.directory, selectionBase, head)
  const requestedSet = new Set(requested)
  const unrelated = committed.filter((path) => !requestedSet.has(path))
  if (unrelated.length)
    throw recovery(`Committed changes outside this selection were found (${unrelated.join(", ")}).`)

  const dirty = await worktreeDirtyPaths(input.directory, head)
  const dirtySet = new Set(dirty)
  const selectedDirty = requested.filter((path) => dirtySet.has(path))
  const committedSet = new Set(committed)
  let unavailable = requested.filter((path) => !committedSet.has(path) && !dirtySet.has(path))
  // A returned worker can keep an unchanged path from the original work in its selection.
  if (returned && unavailable.length) {
    const prior = new Set(await candidatePaths(input.directory, input.attemptBase, selectionBase))
    unavailable = unavailable.filter((path) => !prior.has(path))
  }
  if (unavailable.length)
    throw recovery(
      `Selected paths have no current committed or dirty content (${unavailable.join(", ")}).`,
    )

  // The private snapshot starts from current HEAD and adds only selected dirty paths. Existing
  // committed selected paths remain its ancestors; unrelated dirt must still be explicitly left.
  const selected = await snapshotSelectedCommit({
    ...input,
    parent: head,
    commitPaths: selectedDirty,
  })
  return selected
}

/** Compare the selected tree with the live checkout without creating another candidate. */
export async function inspectSelectionCurrent(
  directory: string,
  candidate: Pick<SelectedCommit, "parent" | "commit"> & {
    commitPaths?: readonly string[]
    leaveUncommittedPaths?: readonly string[]
  },
): Promise<CurrentSelection> {
  const head = await gitAsync(directory, ["rev-parse", "HEAD"])
  const changed = await changedPaths(directory, candidate.parent)
  const selectedPaths =
    candidate.commitPaths ?? (await candidatePaths(directory, candidate.parent, candidate.commit))
  const selected = new Set(selectedPaths)
  const left = new Set(candidate.leaveUncommittedPaths ?? [])
  const unaccounted = changed.filter((path) => !selected.has(path) && !left.has(path))
  let selectedChanged = false
  if (selectedPaths.length) {
    const indexDirectory = await mkdtemp(join(tmpdir(), "lazers-selection-compare-"))
    const environment = { GIT_INDEX_FILE: join(indexDirectory, "index") }
    try {
      await gitAsync(directory, ["read-tree", candidate.parent], undefined, environment)
      await gitAsync(
        directory,
        ["add", "--all", "--", ...literalPathspecs(selectedPaths)],
        undefined,
        environment,
      )
      await gitAsync(
        directory,
        ["diff", "--cached", "--quiet", candidate.commit],
        undefined,
        environment,
      )
    } catch {
      selectedChanged = true
    } finally {
      await rm(indexDirectory, { recursive: true, force: true })
    }
  }
  const parentUnchanged = head === candidate.parent
  return {
    current: parentUnchanged && !selectedChanged && unaccounted.length === 0,
    parentUnchanged,
    selectedChanged,
    changedPaths: changed,
    unaccountedPaths: unaccounted,
  }
}

function literalPathspecs(paths: readonly string[]): string[] {
  return paths.map((path) => `:(literal)${path}`)
}

/** Boolean convenience for the packet and Jev stage. */
export async function selectionStillCurrent(
  directory: string,
  candidate: Pick<SelectedCommit, "parent" | "commit"> & {
    commitPaths?: readonly string[]
    leaveUncommittedPaths?: readonly string[]
  },
): Promise<boolean> {
  return (await inspectSelectionCurrent(directory, candidate)).current
}

/** Paths represented by a private candidate tree, independent of the live checkout. */
export async function candidatePaths(
  directory: string,
  parent: string,
  candidate: string,
): Promise<string[]> {
  const output = await gitAsync(directory, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    parent,
    candidate,
  ])
  return [...new Set(output.split("\0").filter(Boolean))].sort()
}
