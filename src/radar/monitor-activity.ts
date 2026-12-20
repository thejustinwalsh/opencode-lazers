import type { StreamRow } from "./live-view.ts"
import { radarSessionRef } from "./session-identity.ts"

type ActivityStream = {
  error(): Error | undefined
  loaded(): boolean
  before(): number | "more"
  after(): number | "more"
  /** Last row of an activity-time-descending head window bounds older omitted history. */
  oldestActivityAt?(): number | null
}

type TranscriptStream = ActivityStream & {
  items(): readonly unknown[]
}

/** Read stored transcript state and stream coverage without making a live host request. */
export function monitorActivity(
  transcripts: TranscriptStream,
  sessionIDs: readonly string[],
  streams: readonly (ActivityStream | undefined)[],
  qualify = false,
) {
  const rows = transcripts.items().map((row) => row as StreamRow)
  const read = new Map(
    rows.map((row) => [radarSessionRef(row, qualify).key, String(row.read_state)] as const),
  )
  const phasesLoading = new Set(
    sessionIDs.filter((id) => !transcripts.loaded() || (read.get(id) ?? "not-read") === "not-read"),
  )
  const phasesUnavailable = new Set(
    sessionIDs.filter(
      (id) => read.has(id) && read.get(id) !== "available" && read.get(id) !== "not-read",
    ),
  )
  const open = streams.filter((stream): stream is ActivityStream => stream !== undefined)
  let truncatedStreams = 0
  let recentTruncatedAt: number | undefined
  for (const stream of open) {
    if (stream.before() !== 0) {
      truncatedStreams++
      continue
    }
    if (stream.after() === 0) continue
    const boundary = stream.oldestActivityAt?.()
    if (typeof boundary === "number" && Number.isFinite(boundary)) {
      recentTruncatedAt = Math.max(recentTruncatedAt ?? -Infinity, boundary)
    } else truncatedStreams++
  }
  return {
    phasesLoading,
    phasesUnavailable,
    pendingStreams: open.filter((stream) => !stream.loaded()).length,
    truncatedStreams,
    ...(recentTruncatedAt !== undefined ? { recentTruncatedAt } : {}),
    activityReadFailed: open.some((stream) => stream.error() !== undefined),
  }
}
