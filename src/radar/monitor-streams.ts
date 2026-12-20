import {
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  mapArray,
  untrack,
  type Accessor,
} from "solid-js"
import type { Columns } from "../streams/frame.ts"
import type { SourceRef } from "../streams/source.ts"
import { nextActivityWindow } from "./flow-window.ts"
import type { StreamAnchorInput } from "../streams/contract.ts"
import { createStream, type GuiStream, type StreamsTransport } from "../streams/gui.ts"
import { liveHistoryRef, radarHistoryRef } from "../streams/sources/live-history-ref.ts"
import { radarFlowRefs } from "../streams/sources/radar-flow-ref.ts"
import { radarRefs, type RadarScope } from "../streams/sources/radar-ref.ts"
import { assembleLive, type RadarLive, type StreamRow } from "./live-view.ts"
import { monitorActivity } from "./monitor-activity.ts"
import { radarSessionRef, type RadarSessionRef } from "./session-identity.ts"

/**
 * The Monitor's reads, all streams over stored rows: no live read, no response cap, no event
 * replay. A stream refreshes when its rows change; nothing here polls.
 *
 * ```
 * radar.sessions (40) ─┬─ per session: radar.nativeCalls (18)
 * radar.assignments (40)┼─ per session: radar.steps (18)
 *                       └─ per worker:  liveHistory toolsOnly (18)
 * radar.transcripts (every session listed) ─► which sessions' phases are still being read
 * radar.scheduler (1), radar.workload (1)
 *                         └─────────────► assembleLive ─► RadarLive
 * ```
 *
 * Window basis: the old read drew at most 32 sessions; 40 is those plus 8 of slop. A worker whose
 * session is outside that window (older than 40 newer sessions) is read by its own session
 * stream, so no running worker is dropped. Calls and steps: the old read kept 17 progress rows per
 * session; a lane of 9 shown plus 9 of slop is 18. Monitor shows current calls and the latest
 * finished one; Flow counts the last two minutes.
 */
const SESSIONS_WINDOW = 40
const CALLS_WINDOW = 18
const STEPS_WINDOW = 18

export type RadarMonitorData = {
  key: string
  live?: RadarLive
  loading: boolean
  stale: boolean
  error: string
  /** Raw text of the last failed read; cleared by the next good frame. */
  readError?: string
  /** Epoch ms the rows were last assembled. */
  asOf?: number
  connection: "connecting" | "connected" | "reconnecting" | "disconnected"
  selectedSessionID: string | null
  inventory?: {
    sessions: InventoryPage
    assignments: InventoryPage
  }
}

type InventoryPage = {
  visible: number
  before: number | "more"
  after: number | "more"
  move: (direction: "previous" | "next") => void
}

function inventoryPage<C extends Columns>(stream: GuiStream<C>) {
  // A short tail slides fewer than a full page. Keep only the preceding page's anchor,
  // so Previous restores that page instead of overshooting it by the overlap.
  let previousPage: StreamAnchorInput | undefined
  const move: InventoryPage["move"] = (direction) => {
    if (direction === "next" && stream.after()) {
      const id = asRow(stream.items()[0]).id
      previousPage =
        stream.before() === 0
          ? "head"
          : { key: [typeof id === "string" ? id : Number(id)], place: "start" }
      stream.slide(SESSIONS_WINDOW)
    } else if (direction === "previous" && stream.before()) {
      if (stream.after() === 0 && previousPage) stream.seek(previousPage)
      else stream.slide(-SESSIONS_WINDOW)
      previousPage = undefined
    }
  }
  return (): InventoryPage => ({
    visible: stream.items().length,
    before: stream.before(),
    after: stream.after(),
    move,
  })
}

export type MonitorSource = {
  key: string
  transport: StreamsTransport
  projectDirectory: string
  scope?: RadarScope & { kind: "session" | "project" }
  allProjects?: boolean
  includeUnmanagedSessions: boolean
  online: () => boolean
}

const asRow = (row: unknown) => row as StreamRow
const rowsOf = <C extends Columns>(stream: GuiStream<C> | undefined) =>
  (stream?.items() ?? []).map(asRow) as readonly StreamRow[]

type SessionStreams = {
  sessionID: string
  calls?: GuiStream<typeof liveHistoryRef.columns>
  native: GuiStream<typeof radarRefs.nativeCalls.columns>
  steps: GuiStream<typeof radarFlowRefs.steps.columns>
}

function collectActivity(perSession: readonly SessionStreams[]) {
  const calls = new Map<string, readonly StreamRow[]>()
  const nativeCalls = new Map<string, readonly StreamRow[]>()
  const steps = new Map<string, readonly StreamRow[]>()
  for (const item of perSession) {
    nativeCalls.set(item.sessionID, rowsOf(item.native))
    if (item.calls) calls.set(item.sessionID, rowsOf(item.calls))
    steps.set(item.sessionID, rowsOf(item.steps))
  }
  return { calls, nativeCalls, steps }
}

function supplementalSessions(
  own: readonly { ref: RadarSessionRef; stream: GuiStream<typeof radarRefs.sessions.columns> }[],
) {
  return own.flatMap(({ ref, stream }) =>
    rowsOf(stream).filter((value) => value.session_id === ref.sessionID),
  )
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((item, index) => item === b[index])

/** The Monitor's streams for one source; the caller disposes them with its owner. */
function createMonitorStreams(source: MonitorSource): Accessor<RadarMonitorData> {
  const base = { projectDirectory: source.projectDirectory, scope: source.scope }
  const qualify = source.scope === undefined
  const sessions = createStream(source.transport, radarRefs.sessions, () => ({
    filter: base,
    order: "recent",
    window: SESSIONS_WINDOW,
  }))
  const assignments = createStream(source.transport, radarRefs.assignments, () => ({
    filter: base,
    order: "recent",
    window: SESSIONS_WINDOW,
  }))
  const sessionsPage = inventoryPage(sessions)
  const assignmentsPage = inventoryPage(assignments)
  const scheduler = createStream(source.transport, radarRefs.scheduler, () => ({
    filter: base,
    order: "key",
    window: 1,
  }))
  const workload = createStream(source.transport, radarRefs.workload, () => ({
    filter: base,
    order: "key",
    window: 1,
  }))

  const windowed = createMemo(
    () =>
      new Map(
        rowsOf(sessions).map((row) => {
          const ref = radarSessionRef(row, qualify)
          return [ref.key, ref] as const
        }),
      ),
  )
  const attempts = createMemo(
    () =>
      new Map(
        rowsOf(assignments).map((row) => {
          const ref = radarSessionRef(row, qualify)
          return [ref.key, { ref, attemptID: String(row.id) }] as const
        }),
      ),
  )
  const listed = createMemo(() => {
    const refs = new Map(windowed())
    for (const [key, { ref }] of attempts()) refs.set(key, ref)
    return [...refs.values()].toSorted((a, b) => a.key.localeCompare(b.key))
  })
  const keys = createMemo(
    () =>
      listed().map((ref) =>
        JSON.stringify([
          ref.key,
          ref.sessionID,
          ref.ownerDirectory ?? null,
          attempts().get(ref.key)?.attemptID ?? null,
        ]),
      ),
    [],
    { equals: sameList },
  )
  const activityRead = <F, C extends Columns>(
    ref: SourceRef<F, C>,
    filter: F,
    initial: number,
    column: string,
  ) => {
    const [window, setWindow] = createSignal(initial)
    const stream = createStream(source.transport, ref, () => ({
      filter,
      order: "activity",
      window: window(),
    }))
    createEffect(() => {
      if (!stream.loaded()) return
      const at = (stream.items().at(-1) as StreamRow | undefined)?.[column]
      const next = nextActivityWindow(
        window(),
        stream.after(),
        typeof at === "number" ? at : null,
        Date.now(),
      )
      if (next !== window()) setWindow(next)
    })
    return stream
  }
  const perSession = createMemo(
    mapArray(keys, (key) => {
      const [id, sessionID, owner, attemptID] = JSON.parse(key) as [
        string,
        string,
        string | null,
        string | null,
      ]
      const one = { ...base, sessionID, ownerDirectory: owner ?? undefined }
      const streams: SessionStreams = {
        sessionID: id,
        native: activityRead(radarRefs.nativeCalls, one, CALLS_WINDOW, "last_observed_at"),
        // Every shown session's model steps are stored (Architect and unmanaged ones too).
        steps: activityRead(radarFlowRefs.steps, one, STEPS_WINDOW, "activity_at"),
      }
      if (attemptID) {
        streams.calls = activityRead(
          source.scope ? liveHistoryRef : radarHistoryRef,
          { ...one, attemptID, toolsOnly: true },
          CALLS_WINDOW,
          "activity_at",
        )
      }
      return streams
    }),
  )
  /**
   * Workers outside the sessions window right now, each read by its own session row. Keyed on
   * membership, not fixed when the worker first appears: a worker that enters the window drops
   * its own stream (else it is listed twice), one that leaves it gets one (else it is dropped).
   */
  const outside = createMemo(
    () => [...attempts().keys()].filter((id) => !windowed().has(id)).toSorted(),
    [],
    { equals: sameList },
  )
  const own = createMemo(
    mapArray(outside, (key) => {
      const ref = attempts().get(key)!.ref
      return {
        ref,
        stream: createStream(source.transport, radarRefs.sessions, () => ({
          filter: {
            ...base,
            sessionID: ref.sessionID,
            ownerDirectory: ref.ownerDirectory,
            exactSession: true,
          },
          order: "recent",
          window: 1,
        })),
      }
    }),
  )
  /** Every session the Monitor reads: their stored transcript read state says what is final. */
  const transcriptKeys = createMemo(() => listed().map((ref) => ref.key), [], { equals: sameList })
  const transcripts = createStream(source.transport, radarFlowRefs.transcripts, () => {
    const ids = transcriptKeys()
    const refs = new Map(untrack(listed).map((ref) => [ref.key, ref]))
    return {
      filter: {
        ...base,
        sessionIDs: ids.map((key) => refs.get(key)!.sessionID),
        ...(qualify
          ? {
              owners: ids.map(
                (key) =>
                  [
                    refs.get(key)!.ownerDirectory ?? source.projectDirectory,
                    refs.get(key)!.sessionID,
                  ] as const,
              ),
            }
          : {}),
      },
      order: "key",
      window: Math.max(1, ids.length),
    }
  })

  const streams = () => [
    sessions,
    assignments,
    scheduler,
    workload,
    transcripts,
    ...perSession().flatMap((item) => [item.native, item.calls, item.steps]),
    ...own().map((item) => item.stream),
  ]

  const recent = <C extends Columns>(stream: GuiStream<C> | undefined, column: string) =>
    stream && {
      ...stream,
      oldestActivityAt: () => {
        const row = stream.items().at(-1) as StreamRow | undefined
        const at = row?.[column]
        return typeof at === "number" ? at : null
      },
    }

  const activityStreams = () => [
    sessions,
    assignments,
    transcripts,
    ...perSession().flatMap((item) => [
      recent(item.native, "last_observed_at"),
      recent(item.calls, "activity_at"),
      recent(item.steps, "activity_at"),
    ]),
    ...own().map((item) => item.stream),
  ]

  return createMemo((): RadarMonitorData => {
    const online = source.online()
    const activeStreams = streams()
    const failure = activeStreams.find((stream) => stream?.error())?.error()
    const loaded = sessions.loaded() && assignments.loaded()
    const connection = online ? "connected" : "disconnected"
    if (!loaded)
      return {
        key: source.key,
        loading: true,
        stale: !online,
        error: failure ? `Live observation is unavailable. ${failure.message}` : "",
        ...(failure ? { readError: failure.message } : {}),
        connection,
        selectedSessionID: null,
      }
    const activity = monitorActivity(transcripts, transcriptKeys(), activityStreams(), qualify)
    const now = Date.now()
    return {
      key: source.key,
      live: assembleLive({
        scope: source.scope ?? { kind: source.allProjects ? "all" : "project" },
        projectDirectory: source.projectDirectory,
        now,
        includeUnmanagedSessions: source.includeUnmanagedSessions,
        qualifySessions: qualify,
        sessions: [...rowsOf(sessions), ...supplementalSessions(own())],
        assignments: rowsOf(assignments),
        ...(!source.allProjects && scheduler.items()[0]
          ? { scheduler: asRow(scheduler.items()[0]) }
          : {}),
        ...(!source.allProjects && workload.items()[0]
          ? { workload: asRow(workload.items()[0]) }
          : {}),
        ...collectActivity(perSession()),
        ...activity,
      }),
      asOf: now,
      loading: false,
      stale: !online,
      error: failure ? `Refresh failed; showing the last rows. ${failure.message}` : "",
      ...(failure ? { readError: failure.message } : {}),
      connection,
      selectedSessionID: null,
      inventory: {
        sessions: sessionsPage(),
        assignments: assignmentsPage(),
      },
    }
  })
}

/** Open the Monitor's streams under their own owner; `dispose` closes every one. */
export function openMonitorStreams(source: MonitorSource) {
  return createRoot((dispose) => ({ data: createMonitorStreams(source), dispose }))
}
