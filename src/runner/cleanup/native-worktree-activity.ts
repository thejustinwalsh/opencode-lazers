import { fingerprint } from "../../identity.ts"
import { Session } from "@opencode/schema/session"
import { isAbsolute, relative, resolve, sep } from "node:path"
import type { NativeInboxClient } from "../native.ts"
import type { WorktreeActivityObservation } from "../host.ts"

const PAGE_SIZE = 100

type NativeSession = Awaited<ReturnType<NativeInboxClient["session"]["get"]>>
type WorkerActivity = {
  active: boolean
  pendingInput: boolean
  pendingPermissions: number
  locationPendingPermissions: number
  pendingForms: number
  locationPendingForms: number
  runningShells: number
  pendingJobs: number
}
type ActiveWorkspaceSession = {
  id: string
  status: string
  ancestry: string[]
}

function pathInside(path: string, directory: string) {
  const base = resolve(directory)
  const target = resolve(path)
  const fromBase = relative(base, target)
  return (
    fromBase === "" ||
    (fromBase !== ".." && !fromBase.startsWith(`..${sep}`) && !isAbsolute(fromBase))
  )
}

function requireArray(value: unknown, detail: string): asserts value is unknown[] {
  if (!Array.isArray(value)) throw new Error(`Native worktree ${detail} inventory is unavailable`)
}

async function sessionsAtWorkspace(client: NativeInboxClient, directory: string) {
  const sessions = new Map<string, NativeSession>()
  for (const archived of [false, true]) {
    let cursor: string | undefined
    const seenCursors = new Set<string>()
    for (;;) {
      const page = await client.session.list({
        directory,
        archived,
        limit: PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      })
      requireArray(page?.data, "session")
      for (const session of page.data) {
        if (
          !session ||
          typeof session !== "object" ||
          typeof session.id !== "string" ||
          typeof session.location?.directory !== "string"
        )
          throw new Error("Native worktree session inventory is malformed")
        if (pathInside(session.location.directory, directory))
          sessions.set(session.id, session)
      }
      const next = page.cursor?.next
      if (next === undefined || next === null) break
      if (typeof next !== "string" || seenCursors.has(next))
        throw new Error("Native worktree session cursor is invalid")
      seenCursors.add(next)
      cursor = next
    }
  }
  return [...sessions.values()].sort((left, right) => left.id.localeCompare(right.id))
}

async function activeSessionsAtWorkspace(
  client: NativeInboxClient,
  directory: string,
  workspaceSessionIDs: Set<string>,
) {
  const active = await client.session.active()
  if (!active || typeof active !== "object" || Array.isArray(active))
    throw new Error("Native active-session inventory is unavailable")
  const relevant: ActiveWorkspaceSession[] = []
  for (const [sessionID, status] of Object.entries(active).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (
      !status ||
      typeof status !== "object" ||
      !["idle", "retry", "busy", "running"].includes(status.type)
    )
      throw new Error("Native active-session inventory is contradictory")
    const ancestry: string[] = []
    const visited = new Set<string>()
    let session = await client.session.get({ sessionID: Session.ID.make(sessionID) })
    let inWorkspace =
      pathInside(session.location.directory, directory) ||
      workspaceSessionIDs.has(session.id)
    let parentID = session.parentID
    for (let depth = 0; parentID; depth++) {
      if (depth >= 32)
        throw new Error("Native active-session lineage exceeds the safe inspection depth")
      if (visited.has(parentID))
        throw new Error("Native active-session lineage contains a cycle")
      visited.add(parentID)
      session = await client.session.get({ sessionID: Session.ID.make(parentID) })
      ancestry.push(session.id)
      if (
        pathInside(session.location.directory, directory) ||
        workspaceSessionIDs.has(session.id)
      )
        inWorkspace = true
      parentID = session.parentID
    }
    if (inWorkspace) relevant.push({ id: sessionID, status: status.type, ancestry })
  }
  return relevant
}

async function observeOnce(
  client: NativeInboxClient,
  directory: string,
  observeWorker: (sessionID: string, directory: string) => Promise<WorkerActivity>,
) {
  const target = resolve(directory)
  const [locations, sessions] = await Promise.all([
    client.debug.location.list(),
    sessionsAtWorkspace(client, directory),
  ])
  requireArray(locations, "loaded-location")
  const loaded = locations.some(
    (location) =>
      location &&
      typeof location === "object" &&
      typeof location.directory === "string" &&
      resolve(location.directory) === target,
  )
  const sessionIDs = new Set(sessions.map((session) => session.id))
  const [activeSessions, workers, locationActivity] = await Promise.all([
    activeSessionsAtWorkspace(client, directory, sessionIDs),
    Promise.all(sessions.map((session) => observeWorker(session.id, directory))),
    loaded
      ? Promise.all([
          client.permission.request.list({ location: { directory } }),
          client.form.list({ location: { directory } }),
          client.shell.list({ location: { directory } }),
        ])
      : Promise.resolve(undefined),
  ])

  const permissions: string[] = []
  const forms: string[] = []
  const shells: Array<{ id: string; status: string; cwd: string; started: number }> = []
  if (locationActivity) {
    const [permissionPage, formPage, shellPage] = locationActivity
    requireArray(permissionPage?.data, "permission")
    requireArray(formPage?.data, "form")
    requireArray(shellPage?.data, "shell")
    if (
      resolve(permissionPage.location.directory) !== target ||
      resolve(formPage.location.directory) !== target ||
      resolve(shellPage.location.directory) !== target
    )
      throw new Error("Native worktree location inventory returned another directory")
    for (const entry of permissionPage.data) {
      if (!entry || typeof entry !== "object" || typeof entry.id !== "string")
        throw new Error("Native worktree permission inventory is malformed")
      permissions.push(entry.id)
    }
    for (const entry of formPage.data) {
      if (!entry || typeof entry !== "object" || typeof entry.id !== "string")
        throw new Error("Native worktree form inventory is malformed")
      forms.push(entry.id)
    }
    for (const entry of shellPage.data) {
      if (
        !entry ||
        typeof entry !== "object" ||
        typeof entry.id !== "string" ||
        typeof entry.status !== "string" ||
        typeof entry.cwd !== "string" ||
        typeof entry.time?.started !== "number"
      )
        throw new Error("Native worktree shell inventory is malformed")
      shells.push({
        id: entry.id,
        status: entry.status,
        cwd: entry.cwd,
        started: entry.time.started,
      })
    }
  }

  const blockers = [
    ...(activeSessions.length ? ["native session or descendant is active in the worktree"] : []),
    ...(workers.some((worker) => worker.active) ? ["native worker is active in the worktree"] : []),
    ...(workers.some((worker) => worker.pendingInput)
      ? ["native session has pending input"]
      : []),
    ...(workers.some(
      (worker) => worker.pendingPermissions > 0 || worker.locationPendingPermissions > 0,
    ) || permissions.length > 0
      ? ["worktree has pending permission requests"]
      : []),
    ...(workers.some((worker) => worker.pendingForms > 0 || worker.locationPendingForms > 0) ||
    forms.length > 0
      ? ["worktree has pending forms"]
      : []),
    ...(shells.some(
      (shell) => shell.status === "running" && pathInside(shell.cwd, directory),
    ) || workers.some((worker) => worker.runningShells > 0)
      ? ["native shell is running in the worktree"]
      : []),
    ...(workers.some((worker) => worker.pendingJobs > 0) ? ["native session has pending jobs"] : []),
  ]

  return {
    identity: fingerprint({
      loaded,
      sessions: sessions.map((session) => ({
        id: session.id,
        parentID: session.parentID ?? null,
        directory: resolve(session.location.directory),
        archived: session.time.archived !== undefined,
      })),
      active: activeSessions,
      workers,
      permissions: permissions.sort(),
      forms: forms.sort(),
      shells: shells.sort((left, right) => left.id.localeCompare(right.id)),
    }),
    blockers,
  }
}

/** Observe the exact workspace twice; an unavailable or changing inventory never proves idleness. */
export async function observeNativeWorktreeActivity(
  client: NativeInboxClient,
  directory: string,
  observeWorker: (sessionID: string, directory: string) => Promise<WorkerActivity>,
): Promise<WorktreeActivityObservation> {
  const before = await observeOnce(client, directory, observeWorker)
  const after = await observeOnce(client, directory, observeWorker)
  if (before.identity !== after.identity)
    return {
      state: "unsettled",
      reason: "native worktree activity changed during the final observation",
    }
  if (after.blockers.length)
    return { state: "unsettled", reason: after.blockers.join("; ") }
  return { state: "settled" }
}
