import { FLOW_WINDOW_MS } from "./flow-window.ts"
import type { LiveRows, RadarLive } from "./live-view.ts"
import { radarSessionRef } from "./session-identity.ts"

const ACTIVE_ASSIGNMENT_STATES = new Set(["preparing", "running", "verifying"])

/** Coverage of the bounded stored rows assembled by Monitor. */
export function activityCoverage(rows: LiveRows): NonNullable<RadarLive["activityCoverage"]> {
  const key = (row: LiveRows["sessions"][number]) =>
    radarSessionRef(row, rows.qualifySessions === true).key
  const sessionIDs = new Set(
    rows.sessions.filter((row) => typeof row.session_id === "string").map(key),
  )
  const assignmentIDs = new Set<string>()
  for (const row of rows.assignments) {
    if (typeof row.state !== "string" || !ACTIVE_ASSIGNMENT_STATES.has(row.state)) continue
    if (typeof row.session_id === "string") assignmentIDs.add(key(row))
  }
  const missingSessions = [...assignmentIDs].filter((id) => !sessionIDs.has(id)).length
  const unreadTranscripts = rows.phasesLoading.size
  const unavailableTranscripts = rows.phasesUnavailable?.size ?? 0
  const pendingStreams = rows.pendingStreams ?? 0
  const truncatedStreams = rows.truncatedStreams ?? 0
  const failedReads = rows.activityReadFailed === true

  return {
    complete:
      missingSessions === 0 &&
      unreadTranscripts === 0 &&
      unavailableTranscripts === 0 &&
      pendingStreams === 0 &&
      truncatedStreams === 0 &&
      (rows.recentTruncatedAt === undefined ||
        rows.recentTruncatedAt < rows.now - FLOW_WINDOW_MS) &&
      !failedReads,
    missingSessions,
    unreadTranscripts,
    unavailableTranscripts,
    pendingStreams,
    truncatedStreams,
    ...(rows.recentTruncatedAt !== undefined ? { recentTruncatedAt: rows.recentTruncatedAt } : {}),
    failedReads,
  }
}
