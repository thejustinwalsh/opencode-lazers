import type { MountedSession, SessionRef } from "@opencode/plugin/gui"
import { matchPanelProject } from "../../panel-project.ts"

export type ReviewAttentionCandidate = {
  server: string
  project: string
  sessionID: string
  location: { directory: string; workspaceID?: string }
}

type SessionProject = { id: string; projectID: string; agent?: string }

function normalizedPath(path: string) {
  return path.length > 1 ? path.replace(/\/+$/, "") : path
}

function mountedProject(
  session: SessionRef,
  current: MountedSession | undefined,
): string | undefined {
  if (!current || current.id !== session.id || current.server.id !== session.server.id) return
  return current.project?.worktree ?? current.listedProject?.worktree
}

function compareBinding(left: ReviewAttentionCandidate, right: ReviewAttentionCandidate) {
  return (
    left.sessionID.localeCompare(right.sessionID) ||
    left.location.directory.localeCompare(right.location.directory) ||
    (left.location.workspaceID ?? "").localeCompare(right.location.workspaceID ?? "")
  )
}

/** Open shell tabs, not the server's historical session inventory, define monitored projects. */
export function reviewAttentionCandidates(
  sessions: readonly SessionRef[],
  current?: MountedSession,
): ReviewAttentionCandidate[] {
  const open = [...sessions]
  if (
    current &&
    !open.some((session) => session.id === current.id && session.server.id === current.server.id)
  )
    open.push(current)

  const byServer = new Map<
    string,
    {
      projects: ReturnType<SessionRef["server"]["data"]["project"]["list"]>
      sessions: readonly SessionProject[]
    }
  >()
  const candidates = new Map<string, ReviewAttentionCandidate>()

  for (const session of open) {
    const location = session.location
    if (session.pending || !location?.directory) continue

    let inventory = byServer.get(session.server.id)
    if (!inventory) {
      inventory = {
        projects: session.server.data.project.list(),
        sessions: session.server.data.session.list(),
      }
      byServer.set(session.server.id, inventory)
    }

    const mountedRoot = mountedProject(session, current)
    const mountedMatch = mountedRoot
      ? matchPanelProject(inventory.projects, mountedRoot)
      : undefined
    const sessionInfo = inventory.sessions.find((item) => item.id === session.id)
    if (!sessionInfo?.agent) continue
    const project =
      inventory.projects.find((item) => item.id === sessionInfo?.projectID) ??
      matchPanelProject(inventory.projects, location.directory)
    const canonical = mountedRoot
      ? (mountedMatch?.canonical ?? normalizedPath(mountedRoot))
      : project?.canonical
    if (!canonical) continue

    const candidate: ReviewAttentionCandidate = {
      server: session.server.id,
      project: normalizedPath(canonical),
      sessionID: session.id,
      location: {
        directory: location.directory,
        ...(location.workspaceID === undefined ? {} : { workspaceID: location.workspaceID }),
      },
    }
    const key = JSON.stringify([candidate.server, candidate.project])
    const previous = candidates.get(key)
    if (!previous || compareBinding(candidate, previous) < 0) candidates.set(key, candidate)
  }

  return [...candidates.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, candidate]) => candidate)
}
