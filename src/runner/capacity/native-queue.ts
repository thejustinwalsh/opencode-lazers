import type { Database } from "bun:sqlite"
import {
  MAX_SQLITE_INTEGER,
  nextAdmissionQueueOrder,
  type CapacityAdmissionState,
} from "./admissions.ts"
import { nativeParentRootKeyIn } from "./scopes.ts"

export type NativeQueueRequest = {
  parentSessionID: string
  toolCallID: string
  agent: string
  description: string
  existingSessionID?: string
}

type ExistingNativeAdmission = { id: string; state: CapacityAdmissionState }

type NativeQueueContext = {
  projectKey: string
  projectDirectory: string
  processID: number
  now: number
  request: NativeQueueRequest
}

function findExistingNativeAdmission(
  db: Database,
  projectKey: string,
  request: NativeQueueRequest,
): ExistingNativeAdmission | null | undefined {
  if (request.existingSessionID) {
    const bound = db
      .query<ExistingNativeAdmission, [string, string, string]>(
        `SELECT id,state FROM delegated_agent_admissions
         WHERE project_key=? AND kind='native' AND session_id=? AND parent_session_id=?
           AND state='admitted'`,
      )
      .get(projectKey, request.existingSessionID, request.parentSessionID)
    if (bound) return bound
  }
  return db
    .query<ExistingNativeAdmission, [string]>(
      "SELECT id,state FROM delegated_agent_admissions WHERE request_key=?",
    )
    .get(`native:${request.parentSessionID}:${request.toolCallID}`)
}

function refreshAdmittedNativeAdmission(
  db: Database,
  id: string,
  rootKey: string | null,
  context: NativeQueueContext,
) {
  const { request, processID, now } = context
  db.query(
    `UPDATE delegated_agent_admissions
     SET request_key=?,parent_session_id=?,tool_call_id=?,agent=?,description=?,
         root_key=COALESCE(root_key,?),process_id=?,updated_at=?
     WHERE id=?`,
  ).run(
    `native:${request.parentSessionID}:${request.toolCallID}`,
    request.parentSessionID,
    request.toolCallID,
    request.agent,
    request.description,
    rootKey,
    processID,
    now,
    id,
  )
  return id
}

function queueExistingNativeAdmission(
  db: Database,
  existing: ExistingNativeAdmission,
  rootKey: string | null,
  context: NativeQueueContext,
) {
  const { projectKey, projectDirectory, processID, now, request } = context
  db.query(
    `UPDATE delegated_agent_admissions
     SET request_key=?,project_key=?,project_directory=?,
         state=lz_runner_transition('capacity',state,'queued'),agent=?,description=?,root_key=?,
         priority=0,plan_order=?,task_order=?,queue_order=?,parent_session_id=?,tool_call_id=?,
         session_id=?,process_id=?,created_at=?,updated_at=?
     WHERE id=?`,
  ).run(
    `native:${request.parentSessionID}:${request.toolCallID}`,
    projectKey,
    projectDirectory,
    request.agent,
    request.description,
    rootKey,
    MAX_SQLITE_INTEGER,
    MAX_SQLITE_INTEGER,
    nextAdmissionQueueOrder(db),
    request.parentSessionID,
    request.toolCallID,
    request.existingSessionID ?? null,
    processID,
    now,
    now,
    existing.id,
  )
  return existing.id
}

function insertNativeAdmission(
  db: Database,
  id: string,
  rootKey: string | null,
  context: NativeQueueContext,
) {
  const { projectKey, projectDirectory, processID, now, request } = context
  db.query(
    `INSERT INTO delegated_agent_admissions
     (id,project_key,project_directory,request_key,kind,state,agent,description,priority,
      plan_order,task_order,queue_order,parent_session_id,tool_call_id,session_id,process_id,
      root_key,created_at,updated_at)
     VALUES(?,?,?,?,'native','queued',?,?,0,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    projectKey,
    projectDirectory,
    `native:${request.parentSessionID}:${request.toolCallID}`,
    request.agent,
    request.description,
    MAX_SQLITE_INTEGER,
    MAX_SQLITE_INTEGER,
    nextAdmissionQueueOrder(db),
    request.parentSessionID,
    request.toolCallID,
    request.existingSessionID ?? null,
    processID,
    rootKey,
    now,
    now,
  )
  return id
}

export function ensureNativeAdmissionInTransaction(db: Database, context: NativeQueueContext) {
  const { projectKey, request } = context
  const existing = findExistingNativeAdmission(db, projectKey, request)
  const id = existing?.id ?? crypto.randomUUID()
  const rootKey = nativeParentRootKeyIn(db, request.parentSessionID)
  if (existing?.state === "admitted") {
    // Renew callback ownership, not the execution's start boundary; followups may join the first loop.
    return refreshAdmittedNativeAdmission(db, id, rootKey, context)
  }
  if (existing) return queueExistingNativeAdmission(db, existing, rootKey, context)
  return insertNativeAdmission(db, id, rootKey, context)
}
