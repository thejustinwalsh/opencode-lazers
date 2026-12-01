import { defineSource, operatorDirectories } from "../source.ts"
import { radarOwnerDirectories } from "../../radar/session-identity.ts"
import {
  RADAR_SESSIONS_SOURCE,
  radarSessionColumns,
  type RadarSessionsFilter,
} from "./host-sessions-ref.ts"

/**
 * `radar.sessions` over `host_session_state` (kept by the host session fold,
 * `src/host-sessions/fold.ts`): newest change first, through `host_session_state_recent`, or the
 * parent index for a session and its children.
 *
 * Scope checks carried over from the Radar's `authorize` (`src/observability/rpc.ts`): the
 * caller's session may read this project (`context.assertRead`), and the project is the service's
 * own directory, whatever the caller sent. Foreign sessions are never stored, so the read needs
 * no project id check.
 */
export const radarSessionsSource = defineSource({
  name: RADAR_SESSIONS_SOURCE,
  table: "host_session_state",
  key: ["id"],
  orders: {
    recent: [
      { column: "updated_at", direction: "desc" },
      { column: "project_directory", direction: "asc" },
      { column: "id", direction: "desc" },
    ],
  },
  async authorize(input: RadarSessionsFilter, context) {
    const directories = operatorDirectories(context)
    if (directories) {
      const { projectDirectory: _clientProject, projectDirectories: _clientPaths, ...rest } = input
      return {
        ...rest,
        projectDirectory: context.projectDirectory,
        projectDirectories: radarOwnerDirectories(directories, input.ownerDirectory),
      }
    }
    const scope = input.scope
    if (!scope?.sessionID || !["session", "project", "all"].includes(scope.kind))
      throw new Error("A Radar read names its scope")
    await context.assertRead(scope.sessionID)
    const { projectDirectories: _clientPaths, ...rest } = input
    return {
      ...rest,
      projectDirectory: context.projectDirectory,
      ...(scope.kind === "session" ? { sessionID: scope.sessionID } : {}),
    }
  },
  filter(input: RadarSessionsFilter) {
    const directories = input.projectDirectories
    const clauses = [
      directories === undefined
        ? "project_directory = ?"
        : directories.length === 0
          ? "0"
          : `project_directory IN (${directories.map(() => "?").join(",")})`,
    ]
    const params: string[] = directories === undefined ? [input.projectDirectory] : [...directories]
    if (input.sessionID !== undefined) {
      clauses.push(
        input.exactSession ? "session_id = ?" : "(session_id = ? OR parent_session_id = ?)",
      )
      params.push(input.sessionID)
      if (!input.exactSession) params.push(input.sessionID)
    }
    if (!input.includeArchived) clauses.push("archived = 0")
    return { where: clauses.join(" AND "), params }
  },
  columns: radarSessionColumns,
})
