import type { StreamRow } from "./live-view.ts"

type ActivityStream = {
  error(): Error | undefined
  loaded(): boolean
  before(): number | "more"
  after(): number | "more"
}

type TranscriptStream = ActivityStream & {
  items(): readonly unknown[]
}

/** Read stored transcript state and stream coverage without making a live host request. */
export function monitorActivity(
  transcripts: TranscriptStream,
  sessionIDs: readonly string[],
  streams: readonly (ActivityStream | undefined)[],
) {
  const rows = transcripts.items().map((row) => row as StreamRow)
  const read = new Map(rows.map((row) => [String(row.session_id), String(row.read_state)] as const))
  const phasesLoading = new Set(
    sessionIDs.filter((id) => !transcripts.loaded() || (read.get(id) ?? "not-read") === "not-read"),
  )
  const phasesUnavailable = new Set(
    sessionIDs.filter(
      (id) => read.has(id) && read.get(id) !== "available" && read.get(id) !== "not-read",
    ),
  )
  const open = streams.filter((stream): stream is ActivityStream => stream !== undefined)
  return {
    phasesLoading,
    phasesUnavailable,
    pendingStreams: open.filter((stream) => !stream.loaded()).length,
    truncatedStreams: open.filter(
      (stream) => stream.before() === "more" || stream.after() === "more",
    ).length,
    activityReadFailed: open.some((stream) => stream.error() !== undefined),
  }
}
