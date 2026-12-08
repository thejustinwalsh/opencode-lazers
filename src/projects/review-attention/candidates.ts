import type { MountedSession, SessionRef } from "@opencode/plugin/gui"
import { matchPanelProject } from "../../panel-project.ts"

export type ReviewAttentionCandidate = {
  server: string
  project: string
  sessionID: string
  location: { directory: string; workspaceID?: string }
}

type SessionProject = { id: string; projectID: string; agent?: string }
type ProjectInventory = {
  projects: ReturnType<SessionRef["server"]["data"]["project"]["list"]>
  sessions: readonly SessionProject[]
}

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

function openSessions(sessions: readonly SessionRef[], current?: MountedSession) {
  const open = [...sessions]
  if (
    current &&
    !open.some((session) => session.id === current.id && session.server.id === current.server.id)
  )
    open.push(current)
  return open
}

function projectInventory(
  session: SessionRef,
  inventories: Map<string, ProjectInventory>,
): ProjectInventory {
  let inventory = inventories.get(session.server.id)
  if (!inventory) {
    inventory = {
      projects: session.server.data.project.list(),
      sessions: session.server.data.session.list(),
    }
    inventories.set(session.server.id, inventory)
  }
  return inventory
}

function canonicalProject(
  session: SessionRef,
  current: MountedSession | undefined,
  inventory: ProjectInventory,
  directory: string,
): string | undefined {
  const sessionInfo = inventory.sessions.find((item) => item.id === session.id)
  if (!sessionInfo?.agent) return

  const mountedRoot = mountedProject(session, current)
  if (mountedRoot) {
    return (
      matchPanelProject(inventory.projects, mountedRoot)?.canonical ?? normalizedPath(mountedRoot)
    )
  }

  return (
    inventory.projects.find((item) => item.id === sessionInfo.projectID)?.canonical ??
    matchPanelProject(inventory.projects, directory)?.canonical
  )
}

function candidateFor(
  session: SessionRef,
  current: MountedSession | undefined,
  inventory: ProjectInventory,
): ReviewAttentionCandidate | undefined {
  const location = session.location
  if (session.pending || !location?.directory) return
  const project = canonicalProject(session, current, inventory, location.directory)
  if (!project) return

  return {
    server: session.server.id,
    project: normalizedPath(project),
    sessionID: session.id,
    location: {
      directory: location.directory,
      ...(location.workspaceID === undefined ? {} : { workspaceID: location.workspaceID }),
    },
  }
}

function rememberCandidate(
  candidates: Map<string, ReviewAttentionCandidate>,
  candidate: ReviewAttentionCandidate,
) {
  const key = JSON.stringify([candidate.server, candidate.project])
  const previous = candidates.get(key)
  if (!previous || compareBinding(candidate, previous) < 0) candidates.set(key, candidate)
}

/** Open shell tabs, not the server's historical session inventory, define monitored projects. */
export function reviewAttentionCandidates(
  sessions: readonly SessionRef[],
  current?: MountedSession,
): ReviewAttentionCandidate[] {
  const inventories = new Map<string, ProjectInventory>()
  const candidates = new Map<string, ReviewAttentionCandidate>()

  for (const session of openSessions(sessions, current)) {
    const candidate = candidateFor(session, current, projectInventory(session, inventories))
    if (candidate) rememberCandidate(candidates, candidate)
  }

  return [...candidates.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, candidate]) => candidate)
}
