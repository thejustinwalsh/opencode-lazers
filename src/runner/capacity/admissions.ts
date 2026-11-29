import type { Database } from "bun:sqlite"
import { globalSettingsIn } from "../../projects/settings.ts"
import { capacityScopeLimits } from "./scopes.ts"

export const ACTIVE_ATTEMPT_STATES = ["preparing", "running"] as const
export const MAX_SQLITE_INTEGER = 2_147_483_647

export type CapacityAdmissionKind = "runner" | "native"
export type CapacityAdmissionState = "queued" | "admitted" | "released" | "cancelled"
type ScopeUsage = { limit: number | null; active: number }

export function nextAdmissionQueueOrder(db: Database) {
  return db
    .query<{ next: number }, []>(
      "SELECT COALESCE(MAX(queue_order),0)+1 AS next FROM delegated_agent_admissions",
    )
    .get()!.next
}

export function queuedAdmissionCount(db: Database, projectKey: string) {
  return db
    .query<{ count: number }, [string]>(
      "SELECT COUNT(*) AS count FROM delegated_agent_admissions WHERE project_key=? AND state='queued'",
    )
    .get(projectKey)!.count
}

export function activeCount(db: Database, projectKey: string) {
  const runnerStates = ACTIVE_ATTEMPT_STATES.map(() => "?").join(",")
  const native = db
    .query<{ count: number }, [string]>(
      `SELECT COUNT(*) AS count FROM delegated_agent_admissions
       WHERE project_key=? AND kind='native' AND state='admitted'`,
    )
    .get(projectKey)!.count
  const runners = db
    .query<{ count: number }, [string, ...string[]]>(
      `SELECT COUNT(*) AS count
       FROM delegated_agent_admissions a
       JOIN runner_attempts r ON r.id=a.attempt_id
       WHERE a.project_key=? AND a.kind='runner' AND a.state='admitted'
         AND r.state IN (${runnerStates})`,
    )
    .get(projectKey, ...ACTIVE_ATTEMPT_STATES)!.count
  return native + runners
}

function activeGlobalCount(db: Database) {
  const runnerStates = ACTIVE_ATTEMPT_STATES.map(() => "?").join(",")
  const native = db
    .query<{ count: number }, []>(
      `SELECT COUNT(*) AS count FROM delegated_agent_admissions
       WHERE kind='native' AND state='admitted'`,
    )
    .get()!.count
  const runners = db
    .query<{ count: number }, string[]>(
      `SELECT COUNT(*) AS count FROM delegated_agent_admissions a
       JOIN runner_attempts r ON r.id=a.attempt_id
       WHERE a.kind='runner' AND a.state='admitted' AND r.state IN (${runnerStates})`,
    )
    .get(...ACTIVE_ATTEMPT_STATES)!.count
  return native + runners
}

function activeRootCount(db: Database, projectKey: string, rootKey: string) {
  const runnerStates = ACTIVE_ATTEMPT_STATES.map(() => "?").join(",")
  const native = db
    .query<{ count: number }, [string, string]>(
      `SELECT COUNT(*) AS count FROM delegated_agent_admissions
       WHERE project_key=? AND root_key=? AND kind='native' AND state='admitted'`,
    )
    .get(projectKey, rootKey)!.count
  const runners = db
    .query<{ count: number }, [string, string, ...string[]]>(
      `SELECT COUNT(*) AS count FROM delegated_agent_admissions a
       JOIN runner_attempts r ON r.id=a.attempt_id
       WHERE a.project_key=? AND a.root_key=? AND a.kind='runner' AND a.state='admitted'
         AND r.state IN (${runnerStates})`,
    )
    .get(projectKey, rootKey, ...ACTIVE_ATTEMPT_STATES)!.count
  return native + runners
}

function hasRoom(scope: ScopeUsage) {
  return scope.limit === null || scope.active < scope.limit
}

function projectUsage(db: Database, projectKey: string, cache: Map<string, ScopeUsage>) {
  let usage = cache.get(projectKey)
  if (!usage) {
    usage = {
      limit: capacityScopeLimits(db, projectKey, null).project,
      active: activeCount(db, projectKey),
    }
    cache.set(projectKey, usage)
  }
  return usage
}

function rootUsage(
  db: Database,
  projectKey: string,
  rootKey: string,
  cache: Map<string, ScopeUsage>,
) {
  const rootID = JSON.stringify([projectKey, rootKey])
  let usage = cache.get(rootID)
  if (!usage) {
    usage = {
      limit: capacityScopeLimits(db, projectKey, rootKey).root,
      active: activeRootCount(db, projectKey, rootKey),
    }
    cache.set(rootID, usage)
  }
  return usage
}

function requestHasCapacity(
  db: Database,
  request: { project_key: string; root_key: string | null },
  projects: Map<string, ScopeUsage>,
  roots: Map<string, ScopeUsage>,
) {
  if (!hasRoom(projectUsage(db, request.project_key, projects))) return false
  return (
    request.root_key === null ||
    hasRoom(rootUsage(db, request.project_key, request.root_key, roots))
  )
}

type QueuedRequest = {
  id: string
  project_key: string
  project_directory: string
  root_key: string | null
}

type UsageCache = {
  projects: Map<string, ScopeUsage>
  roots: Map<string, ScopeUsage>
  loaded: Map<string, boolean>
}

/**
 * Whether another project can dispatch its queued request: one of its checkouts has a live core
 * (`project_presence`). Without the presence table every project counts as loaded.
 */
function projectLoaded(db: Database, request: QueuedRequest, cache: UsageCache) {
  let loaded = cache.loaded.get(request.project_key)
  if (loaded !== undefined) return loaded
  const presence = db
    .query("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='project_presence'")
    .get()
  loaded =
    !presence ||
    Boolean(
      db
        .query<{ present: number }, [string, string, string, string]>(
          `SELECT 1 AS present FROM project_presence p
           WHERE p.path=? OR p.canonical=? OR p.path IN (
             SELECT path FROM lazers_project_paths WHERE key=?
           ) OR p.canonical IN (SELECT path FROM lazers_project_paths WHERE key=?)
           LIMIT 1`,
        )
        .get(
          request.project_directory,
          request.project_directory,
          request.project_key,
          request.project_key,
        ),
    )
  cache.loaded.set(request.project_key, loaded)
  return loaded
}

/** An earlier request holds its place only when its own runtime can dispatch it. */
function canDispatch(
  db: Database,
  earlier: QueuedRequest,
  request: QueuedRequest,
  cache: UsageCache,
) {
  return earlier.project_key === request.project_key || projectLoaded(db, earlier, cache)
}

/** Whether admitting `earlier` would consume a limited scope that `request` also needs. */
function competesForLimitedScope(
  db: Database,
  earlier: QueuedRequest,
  request: QueuedRequest,
  cache: UsageCache,
) {
  if (earlier.project_key !== request.project_key) return false
  if (projectUsage(db, request.project_key, cache.projects).limit !== null) return true
  return (
    request.root_key !== null &&
    earlier.root_key === request.root_key &&
    rootUsage(db, request.project_key, request.root_key, cache.roots).limit !== null
  )
}

/**
 * A queued request is admitted when its global, project and root scopes have room and no earlier
 * eligible request in the shared priority order competes for one of its limited scopes. Another
 * project's request competes only while that project is loaded and can dispatch it. With every
 * applicable ceiling unset nothing competes, so the request is admitted at once, as before capacity.
 */
function admissionTurn(db: Database, request: QueuedRequest) {
  const globalLimit = globalSettingsIn(db).globalSlots
  if (globalLimit !== null && activeGlobalCount(db) >= globalLimit) return false
  const cache: UsageCache = { projects: new Map(), roots: new Map(), loaded: new Map() }
  if (!requestHasCapacity(db, request, cache.projects, cache.roots)) return false

  const queued = db
    .query<QueuedRequest, []>(
      `SELECT id,project_key,project_directory,root_key FROM delegated_agent_admissions
       WHERE state='queued'
       ORDER BY
         CASE WHEN priority>0 THEN priority ELSE ${MAX_SQLITE_INTEGER + 1} END,
         CASE WHEN priority>0 THEN plan_order ELSE queue_order END,
         CASE WHEN priority>0 THEN task_order ELSE 0 END,
         queue_order`,
    )
    .iterate()

  for (const earlier of queued) {
    if (earlier.id === request.id) return true
    if (holdsPlaceAhead(db, earlier, request, globalLimit !== null, cache)) return false
  }
  return false
}

/** An earlier request that shares a limited scope, could be admitted now, and can be dispatched. */
function holdsPlaceAhead(
  db: Database,
  earlier: QueuedRequest,
  request: QueuedRequest,
  globalLimited: boolean,
  cache: UsageCache,
) {
  return (
    (globalLimited || competesForLimitedScope(db, earlier, request, cache)) &&
    requestHasCapacity(db, earlier, cache.projects, cache.roots) &&
    canDispatch(db, earlier, request, cache)
  )
}

export function tryAdmitQueued(
  db: Database,
  input: {
    requestID: string
    projectKey: string
    kind: CapacityAdmissionKind
    processID: number
    now: number
    attemptID?: string
  },
) {
  const request = db
    .query<
      QueuedRequest & { state: CapacityAdmissionState },
      [string, string, CapacityAdmissionKind]
    >(
      "SELECT id,project_key,project_directory,root_key,state FROM delegated_agent_admissions WHERE id=? AND project_key=? AND kind=?",
    )
    .get(input.requestID, input.projectKey, input.kind)
  if (!request) return "unavailable" as const
  if (request.state === "admitted") return "already-admitted" as const
  if (request.state !== "queued") return "waiting" as const
  if (!admissionTurn(db, request)) return "waiting" as const

  const setAttempt = input.attemptID ? "attempt_id=?," : ""
  const values = [
    ...(input.attemptID ? [input.attemptID] : []),
    input.processID,
    input.now,
    input.requestID,
    input.projectKey,
    input.kind,
  ]
  const changed = db
    .query(
      `UPDATE delegated_agent_admissions
       SET state=lz_runner_transition('capacity',state,'admitted'),${setAttempt}process_id=?,updated_at=?
       WHERE id=? AND project_key=? AND kind=? AND state='queued'`,
    )
    .run(...values).changes
  return changed === 1 ? ("admitted" as const) : ("waiting" as const)
}

/**
 * What a capacity waiter can act on: admission states, active attempts and configured ceilings.
 * A pass that rewrites unchanged rows leaves it equal, so it does not wake another pass.
 */
export function capacityWakeSignature(db: Database) {
  const states = db
    .query<Record<CapacityAdmissionState, number | null>, []>(
      `SELECT SUM(state='queued') AS queued,SUM(state='admitted') AS admitted,
              SUM(state='released') AS released,SUM(state='cancelled') AS cancelled
       FROM delegated_agent_admissions`,
    )
    .get()
  const ceilings = db
    .query<{ scope: string; name: string; value: string }, []>(
      `SELECT scope,name,value FROM lazers_settings
       WHERE name IN ('globalSlots','rootSlots','limit') OR name LIKE 'rootLimit:%'
       ORDER BY scope,name`,
    )
    .all()
  return JSON.stringify([states, activeGlobalCount(db), ceilings])
}

/**
 * The attempt's newest runner admission: `queued` while a resumed turn waits for a slot, else when
 * it was last admitted. Waiting for capacity is not a stalled worker.
 */
export function runnerAdmissionIn(db: Database, attemptID: string) {
  return db
    .query<{ state: CapacityAdmissionState; updated_at: number }, [string]>(
      `SELECT state,updated_at FROM delegated_agent_admissions
       WHERE kind='runner' AND attempt_id=? AND state IN ('queued','admitted')
       ORDER BY queue_order DESC LIMIT 1`,
    )
    .get(attemptID)
}
