import { lstat } from "node:fs/promises"
import { join } from "node:path"
import { readSource } from "./source.ts"
import type { TaskRepository } from "../storage.ts"

export type TaskSourcePrincipal = {
  sessionID: string
  agent: string
  signal?: AbortSignal
  /** Request checkout for native relative read rules; origin stays a separate argument. */
  readFrom?: string
}
export type TaskSourcePermission = (
  path: string,
  principal: TaskSourcePrincipal,
  workspace: string,
) => Promise<boolean>

/** Only genuine absence permits another origin; a symlink or unreadable ancestor does not. */
async function absent(root: string, path: string): Promise<boolean> {
  let target = root
  for (const part of path.split("/")) {
    target = join(target, part)
    try {
      if ((await lstat(target)).isSymbolicLink()) return false
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT"
    }
  }
  return false
}

/** A worker can have committed its deletion already; compare with the bound checkout's base. */
export function boundSourceBase(repository: TaskRepository, sessionID: string, workspace: string) {
  return repository.read((db) => {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE name='runner_attempts'").get()) return
    return db
      .query<{ base_commit: string }, [string, string]>(
        "SELECT base_commit FROM runner_attempts WHERE session_id=? AND workspace=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(sessionID, workspace)?.base_commit
  })
}

/** Do not resurrect a worker's tracked deletion from the canonical checkout. */
export async function deletedTaskReferences(
  root: string,
  paths: readonly string[],
  base: string,
  signal?: AbortSignal,
): Promise<Set<string> | undefined> {
  const head = deletedSince(root, paths, "HEAD", signal)
  if (base === "HEAD") return head
  const [fromHead, fromBase] = await Promise.all([head, deletedSince(root, paths, base, signal)])
  if (fromHead && fromBase) return new Set([...fromHead, ...fromBase])
}

async function deletedSince(
  root: string,
  paths: readonly string[],
  base: string,
  signal?: AbortSignal,
): Promise<Set<string> | undefined> {
  signal?.throwIfAborted()
  if (!paths.length) return new Set()
  if (base !== "HEAD" && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) return
  const child = Bun.spawn(
    [
      "git",
      "--literal-pathspecs",
      "diff",
      "--no-ext-diff",
      "--no-renames",
      "--name-only",
      "--diff-filter=D",
      "-z",
      base,
      "--",
      ...paths,
    ],
    { cwd: root, stdout: "pipe", stderr: "ignore" },
  )
  const abort = () => {
    child.kill()
  }
  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) abort()
  try {
    const [status, output] = await Promise.all([child.exited, new Response(child.stdout).text()])
    signal?.throwIfAborted()
    if (status === 0) return new Set(output.split("\0").filter(Boolean))
  } finally {
    signal?.removeEventListener("abort", abort)
  }
}

export async function readTaskSource(input: {
  path: string
  root: string
  canonical: string
  named: boolean
  deleted: ReadonlySet<string> | undefined
  inventory: ReadonlySet<string>
  principal: TaskSourcePrincipal
  allow: TaskSourcePermission
}) {
  const { path, root, canonical, named, deleted, inventory, principal, allow } = input
  let workspace = root
  principal.signal?.throwIfAborted()
  if (!(await allow(path, principal, root)))
    return { path, workspace, unavailable: "permission not granted" }
  if (
    named &&
    canonical !== root &&
    !inventory.has(path) &&
    deleted !== undefined &&
    !deleted.has(path) &&
    (await absent(root, path))
  ) {
    workspace = canonical
    if (!(await allow(path, principal, canonical)))
      return { path, workspace, unavailable: "permission not granted" }
  }
  try {
    const content = await readSource(workspace, path)
    principal.signal?.throwIfAborted()
    return { path, workspace, content }
  } catch {
    principal.signal?.throwIfAborted()
    return { path, workspace, unavailable: "missing or excluded by safe source read" }
  }
}
