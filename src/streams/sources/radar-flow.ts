import { defineSource, operatorDirectories, type StreamContext } from "../source.ts"
import {
  RADAR_FLOW_SOURCES,
  RADAR_STEP_ACTIVITY_SQL,
  radarStepColumns,
  radarTranscriptColumns,
  type RadarStepsFilter,
  type RadarTranscriptsFilter,
} from "./radar-flow-ref.ts"
import type { RadarScope } from "./radar-ref.ts"
import { projectFilter } from "./project-filter.ts"
import { radarOwnerDirectories } from "../../radar/session-identity.ts"

/**
 * The Monitor's model phases over the stored transcript metadata (`src/transcript-meta/schema.ts`).
 *
 * Scope checks carried over from the Radar's `authorize` (`src/observability/rpc.ts`): the
 * caller's session may read this project (`context.assertRead`), the project is the service's own
 * directory whatever the caller sent, and a session view reads only its own session and that
 * session's children (as `radar.sessions` lists them).
 */
/**
 * A session view reads only its own session and that session's children (as `radar.sessions`
 * lists them): one point read per other session on the unique key of `host_session_state`.
 */
export function assertOwnOrChild(
  context: StreamContext,
  scope: RadarScope,
  sessionIDs: readonly string[],
) {
  if (scope.kind !== "session") return
  const child = (id: string) =>
    context.read?.(
      (db) =>
        db
          .query<{ one: number }, [string, string, string]>(
            `SELECT 1 AS one FROM host_session_state
             WHERE project_directory=? AND session_id=? AND parent_session_id=?`,
          )
          .get(context.projectDirectory, id, scope.sessionID) !== null,
    ) === true
  if (!sessionIDs.every((id) => id === scope.sessionID || child(id)))
    throw new Error("Selected session is unavailable in this project scope")
}

async function checked<
  F extends {
    scope?: RadarScope
    projectDirectory: string
    projectDirectories?: readonly string[]
    ownerDirectory?: string
  },
>(input: F, context: StreamContext, sessionIDs: readonly string[]): Promise<F> {
  const directories = operatorDirectories(context)
  if (directories) {
    const {
      scope: _clientScope,
      projectDirectory: _clientProject,
      projectDirectories: _clientDirectories,
      ...rest
    } = input
    return {
      ...rest,
      projectDirectory: context.projectDirectory,
      projectDirectories: radarOwnerDirectories(directories, input.ownerDirectory),
    } as unknown as F
  }
  const scope = input.scope
  if (!scope?.sessionID || !["session", "project", "all"].includes(scope.kind))
    throw new Error("A Radar read names its scope")
  await context.assertRead(scope.sessionID)
  assertOwnOrChild(context, scope, sessionIDs)
  const { projectDirectories: _clientDirectories, ...rest } = input
  return { ...rest, projectDirectory: context.projectDirectory } as unknown as F
}

/** One session's steps, newest first, through `transcript_steps_order`. */
defineSource({
  name: RADAR_FLOW_SOURCES.steps,
  table: `(SELECT *, ${RADAR_STEP_ACTIVITY_SQL} AS activity_at FROM transcript_steps) AS radar_activity_steps`,
  tables: ["transcript_steps"],
  key: ["id"],
  orders: {
    activity: [
      { column: "activity_at", direction: "desc" },
      { column: "id", direction: "desc" },
    ],
    recent: [
      { column: "ordinal", direction: "desc" },
      { column: "id", direction: "desc" },
    ],
  },
  authorize: (input: RadarStepsFilter, context) => checked(input, context, [input.sessionID]),
  filter(input: RadarStepsFilter) {
    const project = projectFilter(input)
    return {
      where: `${project.clause} AND session_id = ?`,
      params: [...project.params, input.sessionID],
    }
  },
  columns: radarStepColumns,
})

/**
 * The read state of the listed sessions (the unique key's index): one row per session the fold has
 * seen. A session with no row is not read yet.
 */
defineSource({
  name: RADAR_FLOW_SOURCES.transcripts,
  table: "transcript_sessions",
  key: ["id"],
  orders: { key: [{ column: "id", direction: "asc" }] },
  authorize: (input: RadarTranscriptsFilter, context) =>
    checked(input, context, input.sessionIDs ?? []),
  filter(input: RadarTranscriptsFilter) {
    const ids = input.sessionIDs ?? []
    if (ids.length === 0) return { where: "0", params: [] }
    const project = projectFilter(input)
    if (input.projectDirectories && input.owners) {
      return {
        where: `${project.clause} AND (project_directory, session_id) IN
          (SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]') FROM json_each(?))`,
        params: [...project.params, JSON.stringify(input.owners)],
      }
    }
    return {
      where: `${project.clause} AND session_id IN (${ids.map(() => "?").join(",")})`,
      params: [...project.params, ...ids],
    }
  },
  columns: radarTranscriptColumns,
  count: { exact: "scan" },
})
