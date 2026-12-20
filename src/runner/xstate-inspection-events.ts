import type { Database } from "bun:sqlite"
import { planJoin } from "./identity-read.ts"

/**
 * Tables which contain authoritative, persisted machine edges.  This is deliberately smaller
 * than the inventory's table set: current-state tables are read by the inventory, while this
 * reader only replays rows that contain a real transition edge.
 */
export const inspectionEventTables = new Set(["task_events", "runner_transitions"])

export type InspectionEventCursor = {
  taskEvents: number
  routedCompletions: number
}

export type InspectionEvent = {
  /** Stable Stately actor/instance ID, not the source row ID. */
  id: string
  event: string
  value: string
  context?: Record<string, unknown>
}

export type InspectionEventBatch = {
  cursor: InspectionEventCursor
  events: InspectionEvent[]
  more: boolean
}

const EMPTY_CURSOR: InspectionEventCursor = { taskEvents: 0, routedCompletions: 0 }
const BATCH_SIZE = 500

function tableExists(db: Database, table: string): boolean {
  return (
    db
      .query<{ name: string }, [string]>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name=? LIMIT 1",
      )
      .get(table)?.name === table
  )
}

function maxID(db: Database, table: string): number {
  if (!tableExists(db, table)) return 0
  try {
    return db.query<{ id: number | null }, []>(`SELECT MAX(id) AS id FROM ${table}`).get()?.id ?? 0
  } catch {
    return 0
  }
}

/** Return a source-specific watermark. A single numeric cursor is unsafe because both tables use
 * independent integer identities and their values can overlap. */
export function inspectionEventWatermark(db: Database): InspectionEventCursor {
  return {
    taskEvents: maxID(db, "task_events"),
    routedCompletions: maxID(db, "runner_transitions"),
  }
}

function projectPlaceholders(projects: readonly string[]) {
  return projects.length ? projects.map(() => "?").join(",") : "NULL"
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function routedCompletionEvent(row: {
  taskID: string
  payload: string
}): InspectionEvent | undefined {
  try {
    const payload = object(JSON.parse(row.payload))
    const actorID = payload?.actorID
    const eventType = payload?.eventType
    const routeState = payload?.routeState
    const failureCount = payload?.failureCount
    const failureLimit = payload?.failureLimit
    if (
      typeof actorID !== "string" ||
      typeof eventType !== "string" ||
      typeof routeState !== "string" ||
      !Number.isSafeInteger(failureCount) ||
      !Number.isSafeInteger(failureLimit)
    )
      return undefined
    return {
      id: actorID,
      event: eventType,
      value: routeState,
      context: {
        taskID: row.taskID,
        failures: failureCount,
        failureLimit,
      },
    }
  } catch {
    return undefined
  }
}

/**
 * Read at most one bounded page from each authoritative event source. `task_events` is the
 * stored trajectory projection and therefore supplies real task-machine `from_state`/`to_state`
 * edges. Routed completion rows are written once per task for a shared route; only the row for the
 * first task in its payload is read to avoid duplicating that one transition.
 */
export function readInspectionEvents(
  db: Database,
  cursor: InspectionEventCursor = EMPTY_CURSOR,
  projects: readonly string[] = [],
): InspectionEventBatch {
  const next: InspectionEventCursor = {
    taskEvents: Math.max(0, Number.isSafeInteger(cursor.taskEvents) ? cursor.taskEvents : 0),
    routedCompletions: Math.max(
      0,
      Number.isSafeInteger(cursor.routedCompletions) ? cursor.routedCompletions : 0,
    ),
  }
  const events: InspectionEvent[] = []
  let more = false

  if (tableExists(db, "task_events")) {
    const rows = db
      .query<
        {
          id: number
          planID: string
          taskID: string
          event: string | null
          fromState: string | null
          toState: string | null
        },
        (string | number)[]
      >(
        `SELECT e.id,e.plan_id AS planID,e.task_id AS taskID,e.event,
                e.from_state AS fromState,e.to_state AS toState
         FROM task_events e
         WHERE e.id>? AND e.project_directory IN (${projectPlaceholders(projects)})
           AND e.kind='transition' AND e.from_state IS NOT NULL AND e.to_state IS NOT NULL
         ORDER BY e.id LIMIT ${BATCH_SIZE}`,
      )
      .all(next.taskEvents, ...projects)
    if (rows.length) next.taskEvents = rows.at(-1)!.id
    else {
      next.taskEvents =
        db
          .query<{ id: number | null }, (string | number)[]>(
            `SELECT MAX(e.id) AS id FROM task_events e
             WHERE e.id>? AND e.project_directory IN (${projectPlaceholders(projects)})
               AND e.kind='transition' AND e.from_state IS NOT NULL AND e.to_state IS NOT NULL`,
          )
          .get(next.taskEvents, ...projects)?.id ?? next.taskEvents
    }
    if (rows.length === BATCH_SIZE) {
      more =
        db
          .query<{ one: number }, (string | number)[]>(
            `SELECT 1 AS one FROM task_events e
             WHERE e.id>? AND e.project_directory IN (${projectPlaceholders(projects)})
               AND e.kind='transition' AND e.from_state IS NOT NULL AND e.to_state IS NOT NULL
             LIMIT 1`,
          )
          .get(next.taskEvents, ...projects)?.one === 1 || more
    }
    for (const row of rows) {
      if (!row.event) continue
      events.push({
        id: `task:${row.planID}:${row.taskID}`,
        event: row.event,
        value: row.toState!,
        context: { planID: row.planID, taskID: row.taskID, from: row.fromState! },
      })
    }
  }

  if (tableExists(db, "runner_transitions")) {
    const rows = db
      .query<{ id: number; taskID: string; payload: string }, (string | number)[]>(
        `SELECT t.id,t.task_id AS taskID,t.payload
         FROM runner_transitions t JOIN runner_plans p ON ${planJoin(db, "runner_transitions", "t", "p.id")}
         WHERE t.id>? AND t.event='ROUTED_COMPLETION_TRANSITION'
           AND json_valid(t.payload)
           AND t.task_id=json_extract(t.payload,'$.taskIDs[0]')
           AND p.project_directory IN (${projectPlaceholders(projects)})
         ORDER BY t.id LIMIT ${BATCH_SIZE}`,
      )
      .all(next.routedCompletions, ...projects)
    if (rows.length) next.routedCompletions = rows.at(-1)!.id
    else {
      next.routedCompletions =
        db
          .query<{ id: number | null }, (string | number)[]>(
            `SELECT MAX(t.id) AS id FROM runner_transitions t JOIN runner_plans p ON ${planJoin(db, "runner_transitions", "t", "p.id")}
             WHERE t.id>? AND t.event='ROUTED_COMPLETION_TRANSITION'
               AND json_valid(t.payload)
               AND t.task_id=json_extract(t.payload,'$.taskIDs[0]')
               AND p.project_directory IN (${projectPlaceholders(projects)})`,
          )
          .get(next.routedCompletions, ...projects)?.id ?? next.routedCompletions
    }
    if (rows.length === BATCH_SIZE) {
      more =
        db
          .query<{ one: number }, (string | number)[]>(
            `SELECT 1 AS one FROM runner_transitions t JOIN runner_plans p ON ${planJoin(db, "runner_transitions", "t", "p.id")}
             WHERE t.id>? AND t.event='ROUTED_COMPLETION_TRANSITION'
               AND json_valid(t.payload)
               AND t.task_id=json_extract(t.payload,'$.taskIDs[0]')
               AND p.project_directory IN (${projectPlaceholders(projects)})
             LIMIT 1`,
          )
          .get(next.routedCompletions, ...projects)?.one === 1 || more
    }
    for (const row of rows) {
      const event = routedCompletionEvent(row)
      if (event) events.push(event)
    }
  }

  return { cursor: next, events, more }
}
