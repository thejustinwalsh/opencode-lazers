import { fingerprint } from "../../identity.ts"
import { Session } from "@opencode/schema/session"
import { realpathSync } from "node:fs"
import { isAbsolute, relative, resolve, sep } from "node:path"
import type { NativeInboxClient } from "../native.ts"
import type { WorktreeActivityObservation } from "../host.ts"

const PAGE_SIZE = 100
const LOCATION_BATCH_SIZE = 16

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
  loadedLocations: string[]
  permissions: string[]
  forms: string[]
  shells: Array<{ location: string; id: string; status: string; cwd: string; started: number }>
}
type NativeLocations = {
  target: string
  physicalTarget: string
  directories: string[]
  targetLoaded: boolean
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

function shellCwdInside(
  cwd: string,
  { target, physicalTarget }: Pick<NativeLocations, "target" | "physicalTarget">,
) {
  return pathInside(cwd, target) || pathInside(physicalPath(cwd), physicalTarget)
}

async function daemonShellDirectories(
  client: NativeInboxClient,
  location: Pick<NativeLocations, "target" | "physicalTarget">,
) {
  if (!client.shellWorkingDirectories)
    throw new Error("Native daemon shell directory inventory is unavailable")
  return (await client.shellWorkingDirectories())
    .filter((cwd) => shellCwdInside(cwd, location))
    .sort()
}

export function daemonShellsInWorkspace(client: NativeInboxClient, directory: string) {
  return daemonShellDirectories(client, {
    target: resolve(directory),
    physicalTarget: physicalPath(directory),
  })
}

function physicalPath(path: string) {
  try {
    return realpathSync.native(path)
  } catch (error) {
    if (isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR"))
      return resolve(path)
    throw error
  }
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

function locationDirectories(value: unknown): string[] {
  requireArray(value, "loaded-location")
  const directories = value.map((location) => {
    if (!isRecord(location) || typeof location.directory !== "string")
      throw new Error("Native worktree loaded-location inventory is malformed")
    return resolve(location.directory)
  })
  const unique = new Set(directories)
  if (unique.size !== directories.length)
    throw new Error("Native worktree loaded-location inventory is contradictory")
  return [...unique].sort()
}

async function nativeLocationsAtWorkspace(
  client: NativeInboxClient,
  directory: string,
): Promise<NativeLocations> {
  const locations = await client.debug.location.list()
  const target = resolve(directory)
  const directories = locationDirectories(locations)
  return {
    target,
    physicalTarget: physicalPath(target),
    directories,
    targetLoaded: directories.includes(target),
  }
}

function validateTargetRequestInventory(
  permissionPage: Awaited<ReturnType<NativeInboxClient["permission"]["request"]["list"]>>,
  formPage: Awaited<ReturnType<NativeInboxClient["form"]["list"]>>,
  target: string,
) {
  requireArray(permissionPage?.data, "permission")
  requireArray(formPage?.data, "form")
  if (
    resolve(permissionPage.location.directory) !== target ||
    resolve(formPage.location.directory) !== target
  )
    throw new Error("Native worktree location inventory returned another directory")
}

function validateShellLocationInventory(
  page: Awaited<ReturnType<NativeInboxClient["shell"]["list"]>>,
  location: string,
) {
  requireArray(page?.data, "shell")
  if (resolve(page.location.directory) !== location)
    throw new Error("Native worktree shell inventory returned another directory")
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

function shellEntry(value: unknown, location: string): WorkspaceActivity["shells"][number] {
  const started = shellStartedAt(value)
  if (
    !hasStringField(value, "id") ||
    !hasStringField(value, "status") ||
    !hasStringField(value, "cwd") ||
    started === undefined
  )
    throw new Error("Native worktree shell inventory is malformed")
  return {
    location,
    id: value.id as string,
    status: value.status as string,
    cwd: value.cwd as string,
    started,
  }
}

function shellEntries(page: { data: unknown[] }, location: string): WorkspaceActivity["shells"] {
  return page.data.map((entry) => shellEntry(entry, location))
}

async function targetRequestActivity(client: NativeInboxClient, target: string, loaded: boolean) {
  if (!loaded) return { permissions: [], forms: [] }
  const [permissionPage, formPage] = await Promise.all([
    client.permission.request.list({ location: { directory: target } }),
    client.form.list({ location: { directory: target } }),
  ])
  validateTargetRequestInventory(permissionPage, formPage, target)
  return {
    permissions: permissionIDs(permissionPage),
    forms: formIDs(formPage),
  }
}

async function shellsAtLocation(
  client: NativeInboxClient,
  location: string,
  locations: NativeLocations,
) {
  const page = await client.shell.list({ location: { directory: location } })
  validateShellLocationInventory(page, location)
  // The native shell records the requested cwd, which can traverse a symlink.
  return shellEntries(page, location).filter(
    (shell) =>
      pathInside(shell.cwd, locations.target) ||
      (shell.status === "running" && shellCwdInside(shell.cwd, locations)),
  )
}

async function shellsAtLoadedLocations(client: NativeInboxClient, locations: NativeLocations) {
  const shells: WorkspaceActivity["shells"] = []
  for (let offset = 0; offset < locations.directories.length; offset += LOCATION_BATCH_SIZE) {
    const batch = locations.directories.slice(offset, offset + LOCATION_BATCH_SIZE)
    const entries = await Promise.all(
      batch.map((location) => shellsAtLocation(client, location, locations)),
    )
    for (const locationShells of entries) shells.push(...locationShells)
  }
  return shells.sort(
    (left, right) => left.location.localeCompare(right.location) || left.id.localeCompare(right.id),
  )
}

async function workspaceActivityAtLoadedLocations(
  client: NativeInboxClient,
  locations: NativeLocations,
): Promise<WorkspaceActivity> {
  const [requests, shells] = await Promise.all([
    targetRequestActivity(client, locations.target, locations.targetLoaded),
    shellsAtLoadedLocations(client, locations),
  ])
  return {
    loadedLocations: locations.directories,
    permissions: requests.permissions,
    forms: requests.forms,
    shells,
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

function locationActivityBlockers(activity: WorkspaceActivity) {
  const blockers: string[] = []
  if (activity.permissions.length) blockers.push("worktree has pending permission requests")
  if (activity.forms.length) blockers.push("worktree has pending forms")
  if (activity.shells.some((shell) => shell.status === "running"))
    blockers.push("native shell is running in the worktree")
  return blockers
}

function activityBlockers(
  activeSessions: ActiveWorkspaceSession[],
  workers: WorkerActivity[],
  locationActivity: WorkspaceActivity,
) {
  return [
    ...new Set([
      ...(activeSessions.length ? ["native session or descendant is active in the worktree"] : []),
      ...workerActivityBlockers(workers),
      ...locationActivityBlockers(locationActivity),
    ]),
  ]
}

function observationIdentity(input: {
  sessions: NativeSession[]
  activeSessions: ActiveWorkspaceSession[]
  workers: WorkerActivity[]
  locationActivity: WorkspaceActivity
  daemonDirectories: string[]
}) {
  const { sessions, activeSessions, workers, locationActivity } = input
  return fingerprint({
    loadedLocations: locationActivity.loadedLocations,
    sessions: sessions.map((session) => ({
      id: session.id,
      parentID: session.parentID ?? null,
      directory: resolve(session.location.directory),
      archived: session.time.archived !== undefined,
    })),
    active: activeSessions,
    workers: workers.map((worker) =>
      Object.fromEntries(Object.entries(worker).filter(([, value]) => value !== undefined)),
    ),
    permissions: locationActivity.permissions.sort(),
    forms: locationActivity.forms.sort(),
    shells: locationActivity.shells,
    daemonDirectories: input.daemonDirectories,
  })
}

async function observeOnce(
  client: NativeInboxClient,
  directory: string,
  observeWorker: (sessionID: string, directory: string) => Promise<WorkerActivity>,
) {
  const [locations, sessions] = await Promise.all([
    nativeLocationsAtWorkspace(client, directory),
    sessionsAtWorkspace(client, directory),
  ])
  const sessionIDs = new Set(sessions.map((session) => session.id))
  const [activeSessions, workers, locationActivity] = await Promise.all([
    activeSessionsAtWorkspace(client, directory, sessionIDs),
    Promise.all(sessions.map((session) => observeWorker(session.id, directory))),
    workspaceActivityAtLoadedLocations(client, locations),
  ])
  // Location inventories miss daemon pipes that outlive an evicted origin.
  // Read the host-wide inventory last in each sample; an empty location list is not proof.
  const daemonDirectories = await daemonShellDirectories(client, locations)
  const blockers = activityBlockers(activeSessions, workers, locationActivity)
  if (daemonDirectories.length) blockers.push("native daemon shell is running in the worktree")
  return {
    identity: observationIdentity({
      sessions,
      activeSessions,
      workers,
      locationActivity,
      daemonDirectories,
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
  if (after.blockers.length) return { state: "unsettled", reason: after.blockers.join("; ") }
  return { state: "settled" }
}
