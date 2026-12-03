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
type WorkspaceActivity = {
  permissions: string[]
  forms: string[]
  shells: Array<{ id: string; status: string; cwd: string; started: number }>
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

function validSession(value: unknown): value is NativeSession {
  if (!value || typeof value !== "object") return false
  if (!("id" in value) || typeof value.id !== "string") return false
  if (!("location" in value) || !value.location || typeof value.location !== "object") return false
  return "directory" in value.location && typeof value.location.directory === "string"
}

async function sessionPage(
  client: NativeInboxClient,
  directory: string,
  archived: boolean,
  cursor?: string,
) {
  const page = await client.session.list({
    directory,
    archived,
    limit: PAGE_SIZE,
    ...(cursor ? { cursor } : {}),
  })
  requireArray(page?.data, "session")
  if (!page.data.every(validSession))
    throw new Error("Native worktree session inventory is malformed")
  return page
}

function sessionIDsAtWorkspace(page: { data: NativeSession[] }, directory: string) {
  return page.data.filter((session) => pathInside(session.location.directory, directory))
}

function nextSessionCursor(
  next: unknown,
  archived: boolean,
  seenCursors: Set<string>,
): string | undefined {
  if (next === undefined || next === null) return undefined
  if (typeof next !== "string" || seenCursors.has(next))
    throw new Error(`Native worktree ${archived ? "archived " : ""}session cursor is invalid`)
  seenCursors.add(next)
  return next
}

async function sessionsForArchive(client: NativeInboxClient, directory: string, archived: boolean) {
  const sessions: NativeSession[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  let done = false
  while (!done) {
    const page = await sessionPage(client, directory, archived, cursor)
    sessions.push(...sessionIDsAtWorkspace(page, directory))
    cursor = nextSessionCursor(page.cursor?.next, archived, seenCursors)
    done = cursor === undefined
  }
  return sessions
}

async function sessionsAtWorkspace(client: NativeInboxClient, directory: string) {
  const sessions = new Map<string, NativeSession>()
  for (const archived of [false, true]) {
    for (const session of await sessionsForArchive(client, directory, archived))
      sessions.set(session.id, session)
  }
  return [...sessions.values()].sort((left, right) => left.id.localeCompare(right.id))
}

function activeEntries(active: unknown) {
  if (!active || typeof active !== "object" || Array.isArray(active))
    throw new Error("Native active-session inventory is unavailable")
  return Object.entries(active)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([sessionID, status]) => {
      if (
        !status ||
        typeof status !== "object" ||
        !["idle", "retry", "busy", "running"].includes(status.type)
      )
        throw new Error("Native active-session inventory is contradictory")
      return { sessionID, status: status.type }
    })
}

async function workspaceSessionLineage(
  client: NativeInboxClient,
  sessionID: string,
  directory: string,
  workspaceSessionIDs: Set<string>,
  status: string,
): Promise<ActiveWorkspaceSession | undefined> {
  const ancestry: string[] = []
  const visited = new Set<string>()
  let session = await client.session.get({ sessionID: Session.ID.make(sessionID) })
  let inWorkspace =
    pathInside(session.location.directory, directory) || workspaceSessionIDs.has(session.id)
  let parentID = session.parentID
  for (let depth = 0; parentID; depth++) {
    if (depth >= 32)
      throw new Error("Native active-session lineage exceeds the safe inspection depth")
    if (visited.has(parentID)) throw new Error("Native active-session lineage contains a cycle")
    visited.add(parentID)
    session = await client.session.get({ sessionID: Session.ID.make(parentID) })
    ancestry.push(session.id)
    if (pathInside(session.location.directory, directory) || workspaceSessionIDs.has(session.id))
      inWorkspace = true
    parentID = session.parentID
  }
  return inWorkspace ? { id: sessionID, status, ancestry } : undefined
}

async function activeSessionsAtWorkspace(
  client: NativeInboxClient,
  directory: string,
  workspaceSessionIDs: Set<string>,
) {
  const entries = activeEntries(await client.session.active())
  const relevant: ActiveWorkspaceSession[] = []
  for (const { sessionID, status } of entries) {
    const session = await workspaceSessionLineage(
      client,
      sessionID,
      directory,
      workspaceSessionIDs,
      status,
    )
    if (session) relevant.push(session)
  }
  return relevant
}

async function workspaceLocationLoaded(client: NativeInboxClient, directory: string) {
  const locations = await client.debug.location.list()
  requireArray(locations, "loaded-location")
  const target = resolve(directory)
  const loaded = locations.some(
    (location) =>
      location &&
      typeof location === "object" &&
      typeof location.directory === "string" &&
      resolve(location.directory) === target,
  )
  return { target, loaded }
}

function validateLocationInventory(
  permissionPage: Awaited<ReturnType<NativeInboxClient["permission"]["request"]["list"]>>,
  formPage: Awaited<ReturnType<NativeInboxClient["form"]["list"]>>,
  shellPage: Awaited<ReturnType<NativeInboxClient["shell"]["list"]>>,
  target: string,
) {
  requireArray(permissionPage?.data, "permission")
  requireArray(formPage?.data, "form")
  requireArray(shellPage?.data, "shell")
  if (
    resolve(permissionPage.location.directory) !== target ||
    resolve(formPage.location.directory) !== target ||
    resolve(shellPage.location.directory) !== target
  )
    throw new Error("Native worktree location inventory returned another directory")
}

function permissionIDs(page: { data: unknown[] }) {
  return page.data.map((entry) => entryID(entry, "permission"))
}

function formIDs(page: { data: unknown[] }) {
  return page.data.map((entry) => entryID(entry, "form"))
}

function entryID(value: unknown, kind: "permission" | "form") {
  if (!hasStringField(value, "id"))
    throw new Error(`Native worktree ${kind} inventory is malformed`)
  return value.id as string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasStringField(value: unknown, field: string): value is Record<string, unknown> {
  return isRecord(value) && typeof value[field] === "string"
}

function shellStartedAt(value: unknown) {
  if (!isRecord(value) || !isRecord(value.time)) return undefined
  return typeof value.time.started === "number" ? value.time.started : undefined
}

function shellEntry(value: unknown): WorkspaceActivity["shells"][number] {
  const started = shellStartedAt(value)
  if (
    !hasStringField(value, "id") ||
    !hasStringField(value, "status") ||
    !hasStringField(value, "cwd") ||
    started === undefined
  )
    throw new Error("Native worktree shell inventory is malformed")
  return {
    id: value.id as string,
    status: value.status as string,
    cwd: value.cwd as string,
    started,
  }
}

function shellEntries(page: { data: unknown[] }): WorkspaceActivity["shells"] {
  return page.data.map(shellEntry)
}

async function workspaceActivityAtLoadedLocation(
  client: NativeInboxClient,
  directory: string,
  target: string,
  loaded: boolean,
): Promise<WorkspaceActivity> {
  if (!loaded) return { permissions: [], forms: [], shells: [] }
  const [permissionPage, formPage, shellPage] = await Promise.all([
    client.permission.request.list({ location: { directory } }),
    client.form.list({ location: { directory } }),
    client.shell.list({ location: { directory } }),
  ])
  validateLocationInventory(permissionPage, formPage, shellPage, target)
  return {
    permissions: permissionIDs(permissionPage),
    forms: formIDs(formPage),
    shells: shellEntries(shellPage),
  }
}

function workerActivityBlockers(workers: WorkerActivity[]) {
  const blockers: string[] = []
  if (workers.some((worker) => worker.active))
    blockers.push("native worker is active in the worktree")
  if (workers.some((worker) => worker.pendingInput))
    blockers.push("native session has pending input")
  if (
    workers.some((worker) => worker.pendingPermissions > 0 || worker.locationPendingPermissions > 0)
  )
    blockers.push("worktree has pending permission requests")
  if (workers.some((worker) => worker.pendingForms > 0 || worker.locationPendingForms > 0))
    blockers.push("worktree has pending forms")
  if (workers.some((worker) => worker.runningShells > 0))
    blockers.push("native shell is running in the worktree")
  if (workers.some((worker) => worker.pendingJobs > 0))
    blockers.push("native session has pending jobs")
  return blockers
}

function locationActivityBlockers(activity: WorkspaceActivity, directory: string) {
  const blockers: string[] = []
  if (activity.permissions.length) blockers.push("worktree has pending permission requests")
  if (activity.forms.length) blockers.push("worktree has pending forms")
  if (
    activity.shells.some((shell) => shell.status === "running" && pathInside(shell.cwd, directory))
  )
    blockers.push("native shell is running in the worktree")
  return blockers
}

function activityBlockers(
  activeSessions: ActiveWorkspaceSession[],
  workers: WorkerActivity[],
  locationActivity: WorkspaceActivity,
  directory: string,
) {
  return [
    ...new Set([
      ...(activeSessions.length ? ["native session or descendant is active in the worktree"] : []),
      ...workerActivityBlockers(workers),
      ...locationActivityBlockers(locationActivity, directory),
    ]),
  ]
}

function observationIdentity(input: {
  loaded: boolean
  sessions: NativeSession[]
  activeSessions: ActiveWorkspaceSession[]
  workers: WorkerActivity[]
  locationActivity: WorkspaceActivity
}) {
  const { loaded, sessions, activeSessions, workers, locationActivity } = input
  return fingerprint({
    loaded,
    sessions: sessions.map((session) => ({
      id: session.id,
      parentID: session.parentID ?? null,
      directory: resolve(session.location.directory),
      archived: session.time.archived !== undefined,
    })),
    active: activeSessions,
    workers,
    permissions: locationActivity.permissions.sort(),
    forms: locationActivity.forms.sort(),
    shells: locationActivity.shells.sort((left, right) => left.id.localeCompare(right.id)),
  })
}

async function observeOnce(
  client: NativeInboxClient,
  directory: string,
  observeWorker: (sessionID: string, directory: string) => Promise<WorkerActivity>,
) {
  const [location, sessions] = await Promise.all([
    workspaceLocationLoaded(client, directory),
    sessionsAtWorkspace(client, directory),
  ])
  const sessionIDs = new Set(sessions.map((session) => session.id))
  const [activeSessions, workers, locationActivity] = await Promise.all([
    activeSessionsAtWorkspace(client, directory, sessionIDs),
    Promise.all(sessions.map((session) => observeWorker(session.id, directory))),
    workspaceActivityAtLoadedLocation(client, directory, location.target, location.loaded),
  ])
  return {
    identity: observationIdentity({
      loaded: location.loaded,
      sessions,
      activeSessions,
      workers,
      locationActivity,
    }),
    blockers: activityBlockers(activeSessions, workers, locationActivity, directory),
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
  if (after.blockers.length) return { state: "unsettled", reason: after.blockers.join("; ") }
  return { state: "settled" }
}
