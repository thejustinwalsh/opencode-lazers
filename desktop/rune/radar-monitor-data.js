// @ts-check
/* global task */

const { windows } = require("./radar-sources")

/** Seconds of frames one assembly covers. */
const ASSEMBLE_WINDOW = 0.05

/**
 * The Monitor's reads for one viewed scope, as `src/radar/monitor-streams.ts` opens them. Every
 * read is a retained stream over stored rows; nothing here polls.
 *
 * ```
 * radar.sessions (40) ─┬─ per listed session: radar.nativeCalls (18)
 * radar.assignments (40)┼─ per listed session: radar.steps (18)
 *                       └─ per worker:         liveHistory toolsOnly (18)
 * radar.transcripts (every listed session) ─► which sessions' phases are still being read
 * radar.scheduler (1), radar.workload (1)
 * a worker outside the sessions window ─► its own radar.sessions row (exactSession, 1)
 *                         └─────────────► assembleLive ─► RadarLive
 * ```
 *
 * `listed` is the sessions window joined with the sessions of the active assignments, so a running
 * worker older than the window keeps its calls, steps and row. A lease refreshes on its own
 * changed event; a change of the listed set opens and closes only the leases that differ.
 *
 * @param {ReturnType<typeof import("./radar-streams").createRadarStreamManager>} streams
 * @param {() => any} models canonical projections (`radar-models.js`), loaded on first use
 * @param {{ changed: () => void, online: () => boolean }} options
 */
function createRadarMonitorData(streams, models, options) {
  /** @type {{target: {id: string, server: string, directory: string}, kind: "session" | "project" | "all", operatorTarget?: {kind: "all" | "project", key?: string}, key: string} | undefined} */
  let source
  let includeUnmanaged = false
  let generation = 0
  /** @type {any} */
  let base
  /** @type {Map<string, {sessionID: string, native: any, steps: any, calls?: any}>} */
  let perSession = new Map()
  /** @type {Map<string, {ref: any, request: any}>} */
  let own = new Map()
  /** @type {{request: any, keys: string[]} | undefined} */
  let transcripts
  /** @type {any} */
  let live
  let asOf = 0
  /** The generation an assembly is pending for. @type {number | undefined} */
  let assembleQueued
  /** A projection that threw on the rows it was given: shown as a read failure, never swallowed. */
  /** @type {Error | undefined} */
  let assembleError
  /** @type {Array<() => Promise<unknown>>} */
  const openQueue = []
  let opening = 0
  /** Anchors of the page before a short last page, so Previous restores it exactly. */
  /** @type {Record<string, any>} */
  const previousPage = {}

  /** @param {string} name @param {any} filter @param {number} window @param {string=} order */
  const request = (name, filter, window, order) => ({
    scope: /** @type {NonNullable<typeof source>} */ (source).target,
    source: name,
    filter,
    window,
    ...(source?.operatorTarget ? { operatorTarget: source.operatorTarget } : {}),
    ...(order ? { order } : {}),
  })

  /** A stream as `monitorActivity` reads one. @param {any} lease */
  const streamOf = (lease) => {
    const info = lease ? streams.info(lease) : undefined
    return {
      items: () => info?.rows ?? [],
      loaded: () => info?.loaded === true,
      before: () => info?.before ?? 0,
      after: () => info?.after ?? 0,
      error: () => info?.error,
      ...(lease?.order === "activity"
        ? {
            oldestActivityAt: () => {
              const at =
                info?.rows.at(-1)?.[
                  lease.source === "radar.nativeCalls" ? "last_observed_at" : "activity_at"
                ]
              return typeof at === "number" ? at : null
            },
          }
        : {}),
    }
  }
  /** @param {any} lease @returns {any[]} */
  const rowsOf = (lease) => (lease ? (streams.info(lease)?.rows ?? []) : [])

  /**
   * One assembly for a burst of frames. Opening a 40-session project answers with over a hundred
   * frames a few milliseconds apart: assembled per frame that is seconds of script, assembled per
   * window it is tens of milliseconds.
   *
   * The pending mark belongs to the generation that set it. A callback left over from a closed
   * scope must not clear the next scope's mark, or that scope's first frames are never assembled
   * and the panel stays loading until some row changes.
   */
  function queueAssemble() {
    const at = generation
    if (assembleQueued === at || task.signal.aborted) return
    assembleQueued = at
    const flush = () => {
      if (assembleQueued !== at) return
      assembleQueued = undefined
      if (at !== generation || task.signal.aborted) return
      guarded(() => {
        reconcile()
        assemble()
      })
      options.changed()
    }
    // The first paint needs the decoded base rows even when a native window's timer stalls.
    // Subsequent bursts use the short batching window to keep large inventories inexpensive.
    if (!live) task.defer(flush)
    else task.delay(ASSEMBLE_WINDOW, flush)
  }

  /** @param {() => void} run */
  function guarded(run) {
    try {
      run()
      assembleError = undefined
    } catch (cause) {
      assembleError = cause instanceof Error ? cause : new Error(String(cause))
    }
  }

  /**
   * Opens at most eight leases at once; a burst of sessions must not flood the service.
   * @param {any} lease
   */
  function open(lease) {
    const at = generation
    openQueue.push(() =>
      at === generation ? streams.read(lease, onLeaseChange).catch(() => []) : Promise.resolve(),
    )
    drain()
  }
  function drain() {
    while (opening < 8 && openQueue.length > 0) {
      const run = /** @type {() => Promise<unknown>} */ (openQueue.shift())
      opening++
      void run().finally(() => {
        opening--
        queueAssemble()
        drain()
      })
    }
  }
  function onLeaseChange() {
    queueAssemble()
  }

  /** Opens and closes the per-session leases so they match the listed sessions. */
  function reconcile() {
    if (!source) return
    const m = models()
    const qualify = source.operatorTarget !== undefined
    const sessions = rowsOf(base.sessions)
    const assignments = rowsOf(base.assignments)
    /** @type {Map<string, any>} */
    const windowed = new Map()
    for (const row of sessions) {
      const ref = m.radarSessionRef(row, qualify)
      windowed.set(ref.key, ref)
    }
    /** @type {Map<string, {ref: any, attemptID: string}>} */
    const attempts = new Map()
    for (const row of assignments) {
      const ref = m.radarSessionRef(row, qualify)
      attempts.set(ref.key, { ref, attemptID: String(row.id) })
    }
    const listed = new Map(windowed)
    for (const [key, { ref }] of attempts) listed.set(key, ref)
    const keys = [...listed.keys()].toSorted()

    /** @type {Map<string, {sessionID: string, native: any, steps: any, calls?: any}>} */
    const next = new Map()
    for (const key of keys) {
      const ref = listed.get(key)
      const attemptID = attempts.get(key)?.attemptID ?? null
      const id = JSON.stringify([ref.key, ref.sessionID, attemptID])
      const kept = perSession.get(id)
      if (kept) {
        for (const name of /** @type {const} */ (["native", "steps", "calls"])) {
          const lease = kept[name]
          const info = lease && streams.info(lease)
          if (!info?.loaded) continue
          const at = info.rows.at(-1)?.[name === "native" ? "last_observed_at" : "activity_at"]
          const window = m.nextActivityWindow(
            lease.window,
            info.after,
            typeof at === "number" ? at : null,
            Date.now(),
          )
          if (window === lease.window) continue
          streams.close(lease)
          kept[name] = { ...lease, window }
          open(kept[name])
        }
        next.set(id, kept)
        continue
      }
      const one = {
        ...base.filter,
        sessionID: ref.sessionID,
        ...(ref.ownerDirectory ? { ownerDirectory: ref.ownerDirectory } : {}),
      }
      /** @type {{sessionID: string, native: any, steps: any, calls?: any}} */
      const entry = {
        sessionID: ref.key,
        native: request("radar.nativeCalls", one, windows.calls, "activity"),
        // Every shown session's model steps are stored (Architect and unmanaged ones too).
        steps: request("radar.steps", one, windows.steps, "activity"),
      }
      if (attemptID)
        entry.calls = request(
          source.operatorTarget ? "radar.history" : "observability.liveHistory",
          { ...one, attemptID, toolsOnly: true },
          windows.calls,
          "activity",
        )
      next.set(id, entry)
      open(entry.native)
      open(entry.steps)
      if (entry.calls) open(entry.calls)
    }
    for (const [id, entry] of perSession) {
      if (next.has(id)) continue
      streams.close(entry.native)
      streams.close(entry.steps)
      if (entry.calls) streams.close(entry.calls)
    }
    perSession = next

    // Workers outside the sessions window right now, each read by its own session row. Keyed on
    // membership: a worker that enters the window drops its own stream, one that leaves gets one.
    /** @type {Map<string, {ref: any, request: any}>} */
    const outside = new Map()
    for (const [key, { ref }] of attempts) {
      if (windowed.has(key)) continue
      const kept = own.get(key)
      if (kept) outside.set(key, kept)
      else {
        const entry = {
          ref,
          request: request(
            "radar.sessions",
            {
              ...base.filter,
              sessionID: ref.sessionID,
              ...(ref.ownerDirectory ? { ownerDirectory: ref.ownerDirectory } : {}),
              exactSession: true,
            },
            1,
            "recent",
          ),
        }
        outside.set(key, entry)
        open(entry.request)
      }
    }
    for (const [key, entry] of own) if (!outside.has(key)) streams.close(entry.request)
    own = outside

    // Every session the Monitor reads: their stored transcript read state says what is final.
    if (!transcripts || transcripts.keys.join("\n") !== keys.join("\n")) {
      if (transcripts) streams.close(transcripts.request)
      transcripts = {
        keys,
        request: request(
          "radar.transcripts",
          {
            ...base.filter,
            sessionIDs: keys.map((key) => listed.get(key).sessionID),
            ...(qualify
              ? {
                  owners: keys.map((key) => [
                    listed.get(key).ownerDirectory ?? source?.target.directory,
                    listed.get(key).sessionID,
                  ]),
                }
              : {}),
          },
          Math.max(1, keys.length),
          "key",
        ),
      }
      open(transcripts.request)
    }
  }

  function assemble() {
    if (!source) return
    const loaded =
      streams.info(base.sessions)?.loaded === true &&
      streams.info(base.assignments)?.loaded === true
    if (!loaded) return
    const m = models()
    const session = [...perSession.values()]
    const activityStreams = [
      base.sessions,
      base.assignments,
      transcripts?.request,
      ...session.flatMap((item) => [item.native, item.calls, item.steps]),
      ...[...own.values()].map((item) => item.request),
    ]
    const activity = m.monitorActivity(
      streamOf(transcripts?.request),
      transcripts?.keys ?? [],
      activityStreams.map((lease) => (lease ? streamOf(lease) : undefined)),
      source.operatorTarget !== undefined,
    )
    const calls = new Map()
    const nativeCalls = new Map()
    const steps = new Map()
    for (const item of session) {
      nativeCalls.set(item.sessionID, rowsOf(item.native))
      if (item.calls) calls.set(item.sessionID, rowsOf(item.calls))
      steps.set(item.sessionID, rowsOf(item.steps))
    }
    const supplemental = [...own.values()].flatMap(({ ref, request: lease }) =>
      rowsOf(lease).filter((/** @type {any} */ row) => row.session_id === ref.sessionID),
    )
    const sessions = [...rowsOf(base.sessions), ...supplemental]
    const scheduler = rowsOf(base.scheduler)[0]
    const workload = rowsOf(base.workload)[0]
    const now = Date.now()
    live = m.assembleLive({
      scope: source.operatorTarget
        ? { kind: source.kind }
        : { kind: source.kind, sessionID: source.target.id },
      projectDirectory:
        sessions.find((/** @type {any} */ row) => row.project_directory)?.project_directory ??
        source.target.directory,
      now,
      includeUnmanagedSessions: includeUnmanaged,
      qualifySessions: source.operatorTarget !== undefined,
      sessions,
      assignments: rowsOf(base.assignments),
      ...(scheduler ? { scheduler } : {}),
      ...(workload ? { workload } : {}),
      calls,
      nativeCalls,
      steps,
      ...activity,
    })
    asOf = now
  }

  /** @param {"sessions" | "assignments"} name */
  function page(name) {
    const lease = base[name]
    const info = streams.info(lease)
    return {
      visible: info?.rows.length ?? 0,
      before: info?.before ?? 0,
      after: info?.after ?? 0,
      /** @param {"previous" | "next"} direction */
      move(direction) {
        const now = streams.info(lease)
        if (!now) return
        if (direction === "next" && now.after) {
          // A short tail slides fewer than a full page. Keep only the preceding page's anchor,
          // so Previous restores that page instead of overshooting it by the overlap.
          const id = now.rows[0]?.id
          previousPage[name] =
            now.before === 0
              ? "head"
              : { key: [typeof id === "string" ? id : Number(id)], place: "start" }
          void streams.slide(lease, windows.sessions)
        } else if (direction === "previous" && now.before) {
          if (now.after === 0 && previousPage[name]) void streams.seek(lease, previousPage[name])
          else void streams.slide(lease, -windows.sessions)
          previousPage[name] = undefined
        }
      },
    }
  }

  function close() {
    generation++
    assembleQueued = undefined
    assembleError = undefined
    if (!source) return
    openQueue.length = 0
    for (const lease of [base.sessions, base.assignments, base.scheduler, base.workload])
      streams.close(lease)
    for (const entry of perSession.values()) {
      streams.close(entry.native)
      streams.close(entry.steps)
      if (entry.calls) streams.close(entry.calls)
    }
    for (const entry of own.values()) streams.close(entry.request)
    if (transcripts) streams.close(transcripts.request)
    perSession = new Map()
    own = new Map()
    transcripts = undefined
    source = undefined
    base = undefined
    live = undefined
    asOf = 0
    previousPage.sessions = undefined
    previousPage.assignments = undefined
  }

  /**
   * Opens the scope's streams; the same scope keeps its leases.
   * @param {{id: string, server: string, directory: string}} target
   * @param {"session" | "project" | "all"} kind
   * @param {{kind: "all" | "project", key?: string}=} operatorTarget
   */
  function openScope(target, kind, operatorTarget) {
    const key = JSON.stringify([
      target.server,
      target.directory,
      target.id,
      kind,
      operatorTarget ?? null,
    ])
    if (source?.key === key) return
    close()
    source = { target, kind, operatorTarget, key }
    // Operator streams carry their authorization target separately. Omitting a client session
    // scope is important for `all`: the service must be free to qualify rows from every project.
    const filter = operatorTarget ? {} : { scope: { kind, sessionID: target.id } }
    base = {
      filter,
      sessions: request("radar.sessions", filter, windows.sessions, "recent"),
      assignments: request("radar.assignments", filter, windows.sessions, "recent"),
      scheduler: request("radar.scheduler", filter, 1, "key"),
      workload: request("radar.workload", filter, 1, "key"),
    }
    open(base.sessions)
    open(base.assignments)
    open(base.scheduler)
    open(base.workload)
  }

  /**
   * The Monitor's data as `RadarMonitorData` (`monitor-streams.ts`) describes it.
   * @returns {any}
   */
  function data() {
    const online = options.online()
    const connection = online ? "connected" : "disconnected"
    if (!source)
      return {
        key: "",
        loading: true,
        stale: true,
        error: "",
        connection: "connecting",
        selectedSessionID: null,
      }
    const leases = [
      base.sessions,
      base.assignments,
      base.scheduler,
      base.workload,
      transcripts?.request,
      ...[...perSession.values()].flatMap((item) => [item.native, item.calls, item.steps]),
      ...[...own.values()].map((item) => item.request),
    ]
    /** @type {Error | undefined} */
    let failure = assembleError
    for (const lease of leases) {
      if (failure) break
      failure = lease ? streams.info(lease)?.error : undefined
    }
    if (!live)
      return {
        key: source.key,
        // Rows that could not be projected are a failure to show, not a load to wait for.
        loading: !assembleError,
        stale: !online,
        error: failure ? `Live observation is unavailable. ${failure.message}` : "",
        ...(failure ? { readError: failure.message } : {}),
        connection,
        selectedSessionID: null,
      }
    return {
      key: source.key,
      live,
      asOf,
      loading: false,
      stale: !online,
      error: failure ? `Refresh failed; showing the last rows. ${failure.message}` : "",
      ...(failure ? { readError: failure.message } : {}),
      connection,
      selectedSessionID: null,
      inventory: { sessions: page("sessions"), assignments: page("assignments") },
    }
  }

  return {
    open: openScope,
    close,
    data,
    /** The scope the open streams read, for readers that share their authorization. */
    source: () => source,
    /** False once the host expired or the panel dropped the scope's leases: read again. */
    alive: () => Boolean(source && (streams.info(base.sessions) || opening || openQueue.length)),
    /**
     * Listing unmanaged sessions changes what is assembled, never what is read.
     * @param {boolean} value
     */
    setIncludeUnmanaged(value) {
      if (includeUnmanaged === value) return
      includeUnmanaged = value
      guarded(assemble)
    },
  }
}

module.exports = { createRadarMonitorData }
