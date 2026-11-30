import { lstat } from "node:fs/promises"
import { join } from "node:path"
import { readSource } from "./source.ts"

export type TaskSourcePrincipal = { sessionID: string; agent: string; signal?: AbortSignal }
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

/** Do not resurrect a worker's tracked deletion from the canonical checkout. */
export async function deletedTaskReferences(
  root: string,
  paths: readonly string[],
  signal?: AbortSignal,
): Promise<Set<string>> {
  signal?.throwIfAborted()
  if (!paths.length) return new Set()
  const child = Bun.spawn(
    ["git", "diff", "--name-only", "--diff-filter=D", "-z", "HEAD", "--", ...paths],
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
    return new Set(status === 0 ? output.split("\0").filter(Boolean) : [])
  } finally {
    signal?.removeEventListener("abort", abort)
  }
}

export async function readTaskSource(input: {
  path: string
  root: string
  canonical: string
  named: boolean
  deleted: ReadonlySet<string>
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
