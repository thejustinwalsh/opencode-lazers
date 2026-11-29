import type { GitObservations } from "../git-observations.ts"
import type { ChangeStatus, ScopeChange } from "../scope.ts"

/**
 * Every useful path an isolated attempt changed so far: commits since its base, then staged,
 * unstaged and untracked (not ignored) paths of the working tree. A path added anywhere counts as
 * added unless it is deleted now. Read through the command's Git observations.
 */
export function workspaceChanges(
  obs: GitObservations,
  workspace: string,
  base: string,
): ScopeChange[] {
  const changes = new Map<string, ChangeStatus>()
  const put = (path: string, status: ChangeStatus) => {
    const previous = changes.get(path)
    // Added since the base and deleted again: no change against the base remains.
    if (status === "deleted" && previous === "added") return void changes.delete(path)
    changes.set(path, status === "modified" && previous === "added" ? "added" : status)
  }
  const committed = obs
    .git(workspace, ["diff", "--name-status", "--no-renames", "-z", base, "HEAD"])
    .split("\0")
    .filter(Boolean)
  for (let index = 0; index + 1 < committed.length; index += 2) {
    const code = committed[index]![0]
    put(committed[index + 1]!, code === "A" ? "added" : code === "D" ? "deleted" : "modified")
  }
  const working = obs
    .git(workspace, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"])
    .split("\0")
    .filter(Boolean)
  for (const entry of working) {
    const code = entry.slice(0, 2)
    const path = entry.slice(3)
    put(
      path,
      code === "??" || code.includes("A") ? "added" : code.includes("D") ? "deleted" : "modified",
    )
  }
  return [...changes]
    .map(([path, status]) => ({ path, status }))
    .sort((a, b) => a.path.localeCompare(b.path))
}
