import type { HostMessage } from "../../src/core/host-messages.ts"
import { messageRows } from "../../src/streams/sources/trajectory-host.ts"
import { trajectoryTranscriptColumns } from "../../src/streams/sources/trajectory-ref.ts"
import { buildTimeline, type TrajectoryEvent } from "../../src/trajectory-panel/projection.ts"
import type { PanelData } from "../../src/trajectory-panel/panel-state.ts"
import {
  attemptFromRow,
  emptyEffort,
  eventFromTranscript,
  recordedAttempt,
} from "../../src/trajectory-panel/rows.ts"
import { coveredIdle } from "../../src/trajectory-panel/idle-coverage.ts"
import { trackTimes } from "../../src/trajectory-panel/tracks.ts"

export const ORIGIN = 1_700_000_000_000
export const MINUTE = 60_000
export const sessionID = "ses-idle-test"
export function message(id: string, type: string, elapsed: number, extra = {}): HostMessage {
  return { id, type, time: { created: ORIGIN + elapsed }, ...extra } as unknown as HostMessage
}

export function rawTranscript(row: unknown[]) {
  return Object.fromEntries(Object.keys(trajectoryTranscriptColumns).map((key, i) => [key, row[i]]))
}

export function panelData(events: TrajectoryEvent[] = []): PanelData {
  const attempt = attemptFromRow(
    {
      id: "a",
      plan_id: "p",
      session_id: sessionID,
      number: 1,
      state: "running",
      started_at: ORIGIN,
    },
    undefined,
  )
  return {
    key: "test",
    tasks: [],
    taskID: "t",
    taskReference: null,
    selection: null,
    recorded: { attempts: [recordedAttempt(attempt, "t")], checks: [] },
    report: {
      task: { id: "t", status: "running", specification: { objective: "idle" } },
      plans: [],
      attempts: [attempt],
      effort: emptyEffort(0),
    },
    events,
    totalEvents: events.length,
    partial: false,
    loadingTranscript: false,
    idleCoverageReady: true,
    loading: false,
    stale: false,
    error: "",
    asOf: ORIGIN + 10 * MINUTE,
  }
}

/** The actual producer, wire columns, parser, coverage projection and timeline used by the panel. */
export function fromMessages(messages: HostMessage[]) {
  const owner = panelData().report!.attempts[0]!
  return messages.flatMap((item, i) =>
    messageRows(item, i, messages[i + 1]).map((row) =>
      eventFromTranscript(rawTranscript(row), owner),
    ),
  )
}

export function timeline(data: PanelData) {
  return buildTimeline(data.recorded, data.asOf, trackTimes(data.events), coveredIdle(data))
}

export const idleMessages = () => [
  message("idle", "idle", 30_000, { outcome: "succeeded" }),
  message("next", "user", 9 * MINUTE, { text: "Continue" }),
]
