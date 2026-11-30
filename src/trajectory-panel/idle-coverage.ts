import type { IdleSpan } from "./axis.ts"
import type { PanelData } from "./panel-state.ts"
import type { TrajectoryEvent } from "./projection.ts"
import { buildTracks } from "./tracks.ts"

const UNKNOWN: IdleSpan = { startMs: -Infinity, endMs: Infinity }
const OPERATIONS = new Set([
  "assistant-step",
  "worker-step",
  "shell",
  "worker-shell",
  "runner-effect",
])

function block(start: number | null, end: number | null): IdleSpan {
  if (start !== null && end !== null && end < start) return UNKNOWN
  return { startMs: start ?? -Infinity, endMs: end ?? Infinity }
}

function endpoint(event: TrajectoryEvent, keys: string[], fallback: number | null | undefined) {
  for (const key of keys) {
    const at = event.timing?.endpoints[key]?.at
    if (typeof at === "number") return at
  }
  return fallback ?? null
}

function operationSpan(event: TrajectoryEvent): IdleSpan {
  // Effects without receipt intervals cannot be dated by their displayed attempt-start point.
  if (event.kind === "runner-effect") return UNKNOWN
  if (event.kind === "shell" || event.kind === "worker-shell")
    return block(
      endpoint(event, ["startedAt"], null),
      endpoint(event, ["completedAt"], event.completedAt),
    )
  return block(
    endpoint(event, ["startedAt", "createdAt"], event.at),
    endpoint(event, ["completedAt"], event.completedAt),
  )
}

/** Subtract both known activity and unknown intervals; even an isolated event splits idle. */
function exclude(span: IdleSpan, blockers: IdleSpan[]) {
  const result: IdleSpan[] = []
  const ordered = blockers.sort((a, b) => a.startMs - b.startMs)
  let start = span.startMs
  for (const block of ordered) {
    if (block.endMs <= start || block.startMs >= span.endMs) continue
    if (block.startMs > start) result.push({ startMs: start, endMs: block.startMs })
    start = Math.max(start, block.endMs)
    if (start >= span.endMs) break
  }
  if (start < span.endMs) result.push({ startMs: start, endMs: span.endMs })
  return result
}

/**
 * Cross-track proof, not a no-events heuristic. The host supplies bounded session-idle coverage;
 * all stored tracks must be loaded and current. Other sessions, checks and operations win over
 * idle, and recording gaps/untimed effects remain unknown. No coverage is retained across frames.
 */
export function coveredIdle(
  data: Pick<PanelData, "idleCoverageReady" | "events" | "report" | "recorded">,
): IdleSpan[] {
  if (!data.idleCoverageReady || !data.report) return []
  const events = data.events
  if (events.some((event) => event.kind === "worker-gap" || event.kind === "compaction")) return []
  const candidates = events.filter(
    (event) =>
      event.kind === "session-idle" &&
      typeof event.at === "number" &&
      event.idleCoverage &&
      event.sessionID &&
      event.attemptID,
  )
  const tracks = buildTracks({ origin: 0, durationMs: 1 }, events, new Map())
  const blockers: IdleSpan[] = tracks.tools.map((tool) => block(tool.start, tool.end))
  if (tracks.untimedTools > 0) return []
  for (const check of data.recorded.checks) blockers.push(block(check.startedAt, check.endedAt))
  for (const event of events) {
    if (OPERATIONS.has(event.kind)) blockers.push(operationSpan(event))
    // The idle boundary itself is not work. Every other fact is at least a point of activity.
    else if (event.kind !== "session-idle" && typeof event.at === "number")
      blockers.push({ startMs: event.at, endMs: event.at })
  }
  return candidates.flatMap((event) => {
    const owner = data.report!.attempts.find((attempt) => attempt.id === event.attemptID)
    if (!owner || owner.sessionID !== event.sessionID || owner.takeover) return []
    // Only the selected session's transcript is observed. Another attempt's last event is not
    // proof its native work stopped; keep its whole remaining range unknown.
    const otherSessions = data.recorded.attempts
      .filter((attempt) => attempt.id !== owner.id)
      .map((attempt) => ({ startMs: attempt.startedAt, endMs: Infinity }))
    return exclude({ startMs: event.at!, endMs: event.idleCoverage!.endAt }, [
      ...blockers,
      ...otherSessions,
    ])
  })
}

type CoverageStream = {
  fresh(): boolean
  before(): number | "more"
  after(): number | "more"
  error(): Error | undefined
}

/** Exhausting acquisition is necessary, not sufficient: coveredIdle still requires native proof. */
export function idleStreamsReady(streams: (CoverageStream | undefined)[]) {
  return streams.every(
    (stream) =>
      stream && stream.fresh() && !stream.error() && stream.before() === 0 && stream.after() === 0,
  )
}
