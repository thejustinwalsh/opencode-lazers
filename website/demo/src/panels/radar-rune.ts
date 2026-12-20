import type { RadarData } from "./radar-answers.ts"
import { radarFixtureRows } from "./radar-streams.ts"
import { RADAR_SOURCES } from "../../../../src/streams/sources/radar-ref.ts"
import { RADAR_FLOW_SOURCES } from "../../../../src/streams/sources/radar-flow-ref.ts"
import { LIVE_HISTORY_SOURCE } from "../../../../src/streams/sources/live-history-ref.ts"
import { RADAR_SESSIONS_SOURCE } from "../../../../src/streams/sources/host-sessions-ref.ts"
import { TASK_SOURCES } from "../../../../src/streams/sources/tasks-ref.ts"
import { T0 } from "../story.ts"

export const panel = "radar"

const ids = {
  project: "/workspace/lazers-demo",
  architect: "ses-demo",
  taskID: (n: number) => `00000001-0000-4000-8000-${n.toString(16).padStart(12, "0")}`,
  attemptID: (n: number) => `00000002-0000-4000-8000-${n.toString(16).padStart(12, "0")}`,
  ref: (n: number) => `LZ-${n}`,
  workerSession: (n: number) => `ses-worker-${n}`,
  abs: (at: number) => Date.UTC(2026, 10, 19, 14, 0, 0) + at,
}

const rowSources = [
  RADAR_SESSIONS_SOURCE,
  RADAR_SOURCES.assignments,
  RADAR_SOURCES.scheduler,
  RADAR_SOURCES.workload,
  RADAR_SOURCES.nativeCalls,
  RADAR_FLOW_SOURCES.steps,
  RADAR_FLOW_SOURCES.transcripts,
  LIVE_HISTORY_SOURCE,
  RADAR_SOURCES.attempt,
  RADAR_SOURCES.group,
  TASK_SOURCES.plans,
  RADAR_SOURCES.nodes,
  RADAR_SOURCES.planEvents,
]

/**
 * The JSON state handed to the Rune plugin. The plugin's stream adapter turns this
 * exact story snapshot into the same source rows used by the browser demo.
 */
export function frame(data: RadarData, chapter: string, at: number) {
  const sessionIDs = [ids.architect, ...data.workers.map((worker) => ids.workerSession(worker.n))]
  const sessionRows = (source: string) =>
    sessionIDs.flatMap((sessionID) => {
      const rows = radarFixtureRows(
        data,
        { source, filter: { sessionID }, order: "recent", window: 1000, position: 0 },
        ids,
      )
      if (source !== LIVE_HISTORY_SOURCE) return rows
      const worker = data.workers.find((item) => ids.workerSession(item.n) === sessionID)
      return rows.map((row) => ({
        ...row,
        session_id: sessionID,
        ...(worker ? { attempt_id: ids.attemptID(worker.n) } : {}),
      }))
    })
  const rows = Object.fromEntries(
    rowSources.map((source) => {
      if (
        source === RADAR_SOURCES.nativeCalls ||
        source === RADAR_FLOW_SOURCES.steps ||
        source === LIVE_HISTORY_SOURCE ||
        source === RADAR_SOURCES.attempt
      )
        return [source, sessionRows(source)]
      if (source === RADAR_FLOW_SOURCES.transcripts)
        return [
          source,
          radarFixtureRows(
            data,
            { source, filter: { sessionIDs }, order: "recent", window: 1000, position: 0 },
            ids,
          ),
        ]
      return [
        source,
        radarFixtureRows(
          data,
          { source, filter: {}, order: "recent", window: 1000, position: 0 },
          ids,
        ),
      ]
    }),
  )
  const groups = Object.fromEntries(
    ["queued", "needs-you", "failed"].map((group) => [
      group,
      radarFixtureRows(
        data,
        {
          source: RADAR_SOURCES.group,
          filter: { group },
          order: "recent",
          window: 1000,
          position: 0,
        },
        ids,
      ),
    ]),
  )
  return {
    revision: `${data.rev}:${chapter}`,
    reset: true,
    chapter,
    now: T0 + at,
    sessionId: "ses-demo",
    rows,
    groups,
  }
}
