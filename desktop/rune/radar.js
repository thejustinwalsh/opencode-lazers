// @ts-check
/* global task */

const ui = require("@opencode/ui")
const { createRadarStreamManager } = require("./radar-streams")
const { createRadarMonitorData } = require("./radar-monitor-data")
const { createRadarPaneData } = require("./radar-pane-data")
const kit = require("./radar-kit")
const { renderRadarMap } = require("./radar-map")
const flow = require("./radar-flow")
const monitor = require("./radar-monitor")
const inspector = require("./radar-inspector")
const metrics = require("./ui-metrics").radar

/**
 * The native Radar panel: the Solid panel's three views (`src/radar/panel.tsx`,
 * `monitor-view.tsx`) over the same stored rows and the same projections.
 *
 * ```
 * streams (radar-monitor-data.js) ─► assembleLive ─► RadarLive
 *   RadarLive ─► visibleSessions ─┬─ Monitor: sessionGroups, sessionActivity   (radar-monitor.js)
 *                                 ├─ Map:     createRadarMap ─► layoutMap      (radar-map.js)
 *                                 └─ Flow:    createFlowModel ─► layoutFlow    (radar-flow.js)
 *   selection ─► details pane: worker attempt, group tasks, feed, models       (radar-inspector.js)
 * ```
 *
 * The projections and layouts are the canonical ones, generated into `radar-models.js`; this file
 * owns what the host owns: the routed session, preferences, selection, the clock and navigation.
 * Streams and the clock stop with the panel: a hidden panel holds no lease and runs no timer.
 *
 * @param {WindowContext} ctx
 * @param {{surface?: boolean, visible?: () => boolean, canClose?: (request: any) => boolean, openTask?: (scope: RadarScope, taskID: string) => void, openSession?: (sessionID: string, directory?: string) => void, openTrajectory?: (scope: RadarScope, taskID: string) => void, openReview?: (scope: RadarScope, open: any) => void, onOpenTask?: (taskID: string) => void, onOpenTasks?: () => void, onOpenSession?: (sessionID: string, directory?: string) => void, onOpenTrajectory?: (taskID: string) => void, onOpenReview?: (row: any) => void}} [options]
 */
function createRadar(ctx, options = {}) {
  const { I18n, Layout, Menu, Server, Servers, Sessions, Store, System, Tabs, Theme } = ctx.services
  const surfaceMode = options.surface === true
  /** @type {string | null} */
  let pulseShader = null
  try {
    pulseShader = ctx.services.Shaders.Load("radar-pulses.wgsl")
  } catch {
    /* Static marks remain available. */
  }
  const openSessionCallback = options.onOpenSession ?? options.openSession
  const changed = ctx.CreateSignal()

  /** @type {RadarScope | undefined} */
  let target
  /** @type {{kind: "all" | "project", key?: string} | undefined} */
  let operatorTarget
  let online = true
  /** The session the person picked; kept while the stream still lists it. @type {string | null} */
  let chosen = null
  /** The inspector describes a session only once the person picks something. */
  let inspecting = false
  /** @type {string | null} */
  let selectedCallID = null
  /** @type {string | null} */
  let mapSelectedID = null
  /** @type {{kind: "session" | "destination", id: string} | null} */
  let flowSelection = null
  /** @type {"feed" | "models"} */
  let flowTab = "feed"
  /** @type {Set<string>} */
  const expanded = new Set()
  /** @type {string | undefined} */
  let copied
  /** A task another panel asked Radar to show, selected once its worker is listed. @type {string | undefined} */
  let pendingTaskID
  let now = Date.now()
  let tickQueued = false
  /** When the current first load began, for the slow-load line. */
  let waitingSince = 0
  /** The pane's size while its divider moves; saved once the drag rests. @type {number | undefined} */
  let draggedSize
  let sizeSaveQueued = false
  let olderVersion = 0
  /** @type {string} */
  let modelsError = ""
  /** @type {any} */
  let loadedModels

  /** The canonical projections, loaded on first use so a load failure stays inside this panel. */
  function models() {
    if (!loadedModels) loadedModels = require("./radar-models")
    return loadedModels
  }

  const visible = () => {
    if (!target) return false
    if (options.visible) return options.visible()
    const state = Layout.PanelState("radar", target.id)
    return state === undefined || state === "selected" || state === "visible"
  }
  const streams = createRadarStreamManager(ctx, {
    visible,
    ...(options.canClose ? { canClose: options.canClose } : {}),
  })
  const monitorData = createRadarMonitorData(streams, models, {
    changed: onData,
    online: () =>
      surfaceMode
        ? Servers.List().find((entry) => entry.key === target?.server)?.state === "ready"
        : online,
  })
  const paneData = createRadarPaneData(streams, models, {
    changed: () => {
      olderVersion++
      changed.Fire()
    },
  })

  // ---- Preferences: the shape `radarStores.radarView` saves, per session and project. ----

  const INITIAL_VIEW = {
    scope: "session",
    view: "map",
    includeUnmanagedSessions: false,
    showIdle: false,
    monitorSessionID: null,
  }
  const INITIAL_PROJECT = {
    scope: "session",
    session: INITIAL_VIEW,
    project: { ...INITIAL_VIEW, scope: "project" },
  }
  const EMPTY_STORE = { projects: {}, diagnostics: false }
  const dashboardStore = surfaceMode
    ? Store.Value("dashboard-radar-view", /** @type {any} */ (EMPTY_STORE))
    : undefined
  /** @type {SessionStoreValue<any> | undefined} */
  let store
  try {
    if (!surfaceMode) store = Store.SessionValue("radar-view", EMPTY_STORE)
  } catch {
    store = undefined
  }
  /** Preferences of a host whose store refuses the value: kept for this window only. @type {Map<string, any>} */
  const remembered = new Map()

  /** @returns {any} */
  function stored() {
    if (!target) return EMPTY_STORE
    if (dashboardStore) return dashboardStore.Get()
    const kept = remembered.get(target.id)
    if (kept) return kept
    try {
      return store?.Get(target.id) ?? EMPTY_STORE
    } catch {
      return EMPTY_STORE
    }
  }
  /** @param {(draft: any) => void} change */
  function update(change) {
    if (!target) return
    const draft = JSON.parse(JSON.stringify(stored()))
    draft.projects ??= {}
    change(draft)
    if (dashboardStore) {
      dashboardStore.Set(draft)
      return
    }
    try {
      if (!store) throw new Error("no store")
      store.Set(target.id, draft)
      remembered.delete(target.id)
    } catch {
      remembered.set(target.id, draft)
    }
  }
  const projectKey = () =>
    target
      ? JSON.stringify(
          surfaceMode ? [target.server, operatorTarget] : [target.server, target.directory],
        )
      : ""
  /** @returns {any} */
  const project = () => stored().projects?.[projectKey()] ?? INITIAL_PROJECT
  /** @returns {any} */
  function prefs() {
    const state = project()
    return { ...INITIAL_VIEW, ...state[state.scope], scope: state.scope }
  }
  /** @param {any} change */
  function save(change) {
    const key = projectKey()
    if (!key) return
    update((draft) => {
      const value = draft.projects[key] ?? INITIAL_PROJECT
      const scope = change.scope ?? value.scope
      draft.projects[key] = { ...value, scope, [scope]: { ...value[scope], ...change, scope } }
    })
  }
  /** Monitor, Map and Flow. @returns {"monitor" | "map" | "flow"} */
  function viewMode() {
    if (surfaceMode) return "flow"
    if (stored().diagnostics !== true) return "monitor"
    const state = project()
    const saved = state[state.scope]?.view
    return saved === "flow" ? "flow" : "map"
  }
  /** @param {"monitor" | "map" | "flow"} next */
  function changeView(next) {
    const key = projectKey()
    update((draft) => {
      draft.diagnostics = next !== "monitor"
      if (next === "monitor" || !key) return
      const value = draft.projects[key] ?? INITIAL_PROJECT
      draft.projects[key] = { ...value, [value.scope]: { ...value[value.scope], view: next } }
    })
    sync()
  }
  /** The stored details pane of one view: closed and 0.45 by default. @param {string} which */
  function details(which) {
    const saved = prefs().details?.[which]
    const size = draggedSize ?? saved?.size
    return {
      open: saved?.open === true,
      size:
        typeof size === "number" && Number.isFinite(size) && size > 0 && size <= 1 ? size : 0.45,
    }
  }
  /** @param {{open?: boolean, size?: number}} change */
  function saveDetails(change) {
    const which = viewMode()
    const current = prefs().details ?? {}
    save({ details: { ...current, [which]: { ...current[which], ...change } } })
  }
  /** A person picked something: open the pane at its stored size. Never on a refresh. */
  function openDetails() {
    if (!details(viewMode()).open) saveDetails({ open: true })
  }

  // ---- Time: host formatting for clocks, one tick for relative text. ----

  /** `5:43 PM` in the app's language and the person's zone. @param {number | null | undefined} at */
  const clock = (at) => (typeof at === "number" && Number.isFinite(at) ? I18n.Date(at, "time") : "")
  /** `5:43:27 PM`: the same clock to the second. @param {number | null | undefined} at */
  function clockSeconds(at) {
    const text = clock(at)
    if (!text || typeof at !== "number") return text
    const seconds = String(new Date(at).getSeconds()).padStart(2, "0")
    const withSeconds = text.replace(/(\d{1,2}[:.]\d{2})(?![:.]?\d)/, `$1:${seconds}`)
    return withSeconds === text ? `${text}:${seconds}` : withSeconds
  }
  /** `Nov 17 12:58 PM`, or `12:58 PM` for today. @param {number} at */
  function startedText(at) {
    const time = clock(at)
    if (!time) return undefined
    if (new Date(at).toDateString() === new Date(now).toDateString()) return time
    return `${I18n.Date(at, "monthDay")} ${time}`
  }

  /**
   * Relative text reads to the second while something is live; a quiet view re-derives at the
   * model's five seconds.
   */
  function tickSeconds() {
    const data = monitorData.data()
    if (!data.live) return 1
    return derived?.visibility?.active.size ? 1 : 5
  }
  function scheduleTick() {
    if (tickQueued || !target || task.signal.aborted) return
    tickQueued = true
    task.delay(tickSeconds(), () => {
      tickQueued = false
      if (!target || task.signal.aborted || !visible()) return
      now = Date.now()
      changed.Fire()
      scheduleTick()
    })
  }

  // ---- Derived models: recomputed when the rows, the five-second clock or the filter change. ----

  /** @type {any} */
  let derived
  /** @returns {any} */
  function derive() {
    const m = models()
    const data = monitorData.data()
    const live = data.live
    const modelNow = Math.floor(now / 5_000) * 5_000
    const p = prefs()
    const mode = viewMode()
    const sessions = live?.sessions ?? []
    const picked =
      chosen && (!live || sessions.some((/** @type {any} */ s) => s.sessionID === chosen))
        ? chosen
        : null
    const key = [modelNow, p.showIdle === true, inspecting ? picked : null, mode].join("|")
    if (derived && derived.live === live && derived.key === key && derived.data.key === data.key) {
      derived.data = data
      derived.picked = picked
      return derived
    }
    const sameRows = derived && derived.live === live
    const visibility = live
      ? m.visibleSessions(live, modelNow, {
          showIdle: p.showIdle === true,
          selectedID: inspecting ? picked : null,
        })
      : undefined
    const groups = live
      ? m.sessionGroups(live, visibility?.shown)
      : { leading: [], children: new Map() }
    const sessionByID = sameRows
      ? derived.sessionByID
      : new Map(sessions.map((/** @type {any} */ session) => [session.sessionID, session]))
    // Read per session on demand: a view asks only for the rows it draws, and the rows of one
    // `live` are computed once.
    /** @type {Map<string, any>} */
    const lanes = sameRows ? derived.lanes : new Map()
    /** @type {Map<string, any[]>} */
    const lines = sameRows ? derived.lines : new Map()
    /**
     * A session's activity lane: its running calls and the call that finished last.
     * @param {any} session
     */
    const activityOf = (session) => {
      const known = lanes.get(session.sessionID)
      if (known) return known
      const lane = m.sessionActivity(live, session)
      lanes.set(session.sessionID, lane)
      return lane
    }
    /**
     * Every call of a session, for the inspector.
     * @param {string} sessionID
     * @returns {any[]}
     */
    const callsOf = (sessionID) => {
      const known = lines.get(sessionID)
      if (known) return known
      /** @type {any[]} */
      const calls = live ? m.sessionCallLines(live, sessionID) : []
      lines.set(sessionID, calls)
      return calls
    }
    derived = {
      key,
      data,
      live,
      modelNow,
      picked,
      visibility,
      groups,
      sessionByID,
      lanes,
      lines,
      activityOf,
      callsOf,
      flowModel:
        live && mode === "flow" ? m.createFlowModel(live, modelNow, visibility?.shown) : undefined,
      map: live && mode === "map" ? m.createRadarMap(live, modelNow, visibility?.shown) : undefined,
    }
    return derived
  }

  /** What the pane describes, as the Solid view decides it. @param {any} d */
  function selection(d) {
    const mode = viewMode()
    const sessions = d.live?.sessions ?? []
    const selectedSessionID =
      d.picked ??
      sessions.find((/** @type {any} */ s) => s.sessionID === target?.id)?.sessionID ??
      sessions[0]?.sessionID ??
      null
    const selectedSession = selectedSessionID ? d.sessionByID.get(selectedSessionID) : undefined
    const mapSelection = mapSelectedID ? d.map?.nodeByID.get(mapSelectedID) : undefined
    /** The session the pane describes: chosen in Monitor, or by a Map session node. */
    const paneSession =
      mode === "monitor"
        ? inspecting
          ? selectedSession
          : undefined
        : mode === "map" && mapSelection?.sessionID !== undefined
          ? selectedSession
          : undefined
    const paneNode =
      mode === "map" && mapSelection?.sessionID === undefined ? mapSelection : undefined
    return { mode, selectedSessionID, selectedSession, mapSelection, paneSession, paneNode }
  }

  /** Points the pane's own reads at what is selected now. Never called from a render. */
  function sync() {
    if (!target || modelsError) return
    try {
      const d = derive()
      const s = selection(d)
      const source = monitorData.source()
      const attemptID = s.paneSession?.assignment?.attemptID
      const native = s.paneSession
        ? (s.paneSession.nativeSessionID ?? s.paneSession.sessionID)
        : undefined
      paneData.setWorker(
        source,
        s.paneSession && attemptID
          ? {
              key: s.paneSession.sessionID,
              sessionID: native,
              attemptID,
              ...(source?.operatorTarget ? { ownerDirectory: s.paneSession.projectDirectory } : {}),
            }
          : undefined,
      )
      paneData.setGroup(source, s.paneNode ? inspector.groupOf(s.paneNode) : undefined)
      // The attempt's older calls are read only while the pane shows the worker.
      const lines = s.paneSession ? d.callsOf(s.paneSession.sessionID) : []
      const oldest = Math.min(...lines.map((/** @type {any} */ line) => line.startedAt ?? Infinity))
      paneData.setOlder(
        source,
        s.paneSession && attemptID && details(s.mode).open
          ? {
              attemptID,
              sessionID: native,
              ...(source?.operatorTarget ? { ownerDirectory: s.paneSession.projectDirectory } : {}),
              ...(Number.isFinite(oldest) ? { beforeAt: oldest } : {}),
            }
          : undefined,
      )
    } catch (cause) {
      modelsError = cause instanceof Error ? cause.message : String(cause)
    }
    changed.Fire()
  }

  function onData() {
    const data = monitorData.data()
    if (data.live) waitingSince = 0
    if (pendingTaskID && data.live) {
      const worker = data.live.sessions.find(
        (/** @type {any} */ session) => session.assignment?.taskID === pendingTaskID,
      )
      if (worker) {
        pendingTaskID = undefined
        chosen = worker.sessionID
        if (surfaceMode) flowSelection = { kind: "session", id: worker.sessionID }
        inspecting = true
        selectedCallID = null
        save({ monitorSessionID: worker.sessionID })
        openDetails()
      }
    }
    sync()
    scheduleTick()
  }

  // ---- Lifecycle of the panel: the routed session owns the streams. ----

  function clear() {
    monitorData.close()
    paneData.close()
    target = undefined
    operatorTarget = undefined
    derived = undefined
    chosen = null
    inspecting = false
    selectedCallID = null
    mapSelectedID = null
    flowSelection = null
    pendingTaskID = undefined
    draggedSize = undefined
    waitingSince = 0
  }

  /** Opens the scope the preferences name; the same scope keeps its leases. */
  function openStreams() {
    if (!target) return
    const p = prefs()
    try {
      monitorData.setIncludeUnmanaged(p.includeUnmanagedSessions === true)
      // A panel hidden long enough dropped its leases; coming back reads again.
      if (monitorData.source() && !monitorData.alive()) monitorData.close()
      monitorData.open(
        target,
        surfaceMode
          ? operatorTarget?.kind === "all"
            ? "all"
            : "project"
          : p.scope === "project"
            ? "project"
            : "session",
        surfaceMode ? operatorTarget : undefined,
      )
      if (!monitorData.data().live && !waitingSince) waitingSince = Date.now()
      modelsError = ""
    } catch (cause) {
      modelsError = cause instanceof Error ? cause.message : String(cause)
    }
    scheduleTick()
    changed.Fire()
  }

  /** @param {PanelProps} props */
  function activate(props) {
    const session = Sessions.Routed()
    if (!session || session.id !== props.sessionId) return
    if (
      target?.id !== session.id ||
      target.server !== session.serverId ||
      target.directory !== session.directory
    ) {
      clear()
      target = { id: session.id, server: session.serverId, directory: session.directory }
      chosen = prefs().monitorSessionID ?? null
    }
    openStreams()
  }

  // ---- What a person does. ----

  /** @param {RadarScope | undefined} scope */
  const sameScope = (scope) =>
    Boolean(
      scope &&
      target &&
      scope.id === target.id &&
      scope.server === target.server &&
      scope.directory === target.directory,
    )

  /** @param {string} sessionID */
  function chooseSession(sessionID) {
    if (chosen === sessionID) return
    chosen = sessionID
    save({ monitorSessionID: sessionID })
  }
  /** @param {string} sessionID */
  function pressSession(sessionID) {
    inspecting = true
    chooseSession(sessionID)
    selectedCallID = null
    openDetails()
    sync()
  }
  /**
   * The selected call is highlighted in the list; the inspector heading never changes for it.
   * @param {any} line
   */
  function pressLine(line) {
    openDetails()
    inspecting = true
    chooseSession(line.sessionID)
    selectedCallID = selectedCallID === line.id ? null : line.id
    sync()
  }
  /** @param {string} id */
  function pressNode(id) {
    openDetails()
    mapSelectedID = id
    const node = derive().map?.nodeByID.get(id)
    if (node?.sessionID) {
      inspecting = true
      selectedCallID = null
      chooseSession(node.sessionID)
    }
    sync()
  }
  /** @param {{kind: "session" | "destination", id: string} | null} next */
  function pressFlow(next) {
    // Re-selecting the chosen item while collapsed reopens the pane instead.
    if (next === null && flowSelection !== null && !details("flow").open) {
      openDetails()
      changed.Fire()
      return
    }
    flowSelection = next
    if (next) openDetails()
    changed.Fire()
  }
  /** @param {"session" | "project" | "project-all"} choice */
  function changeScope(choice) {
    save(
      choice === "session"
        ? { scope: "session" }
        : { scope: "project", includeUnmanagedSessions: choice === "project-all" },
    )
    chosen = prefs().monitorSessionID ?? null
    openStreams()
    sync()
  }
  /** @param {boolean} show */
  function setShowIdle(show) {
    save({ showIdle: show })
    sync()
  }

  async function chooseScope() {
    const scope = target
    const p = prefs()
    const current =
      p.scope === "session" ? "session" : p.includeUnmanagedSessions ? "project-all" : "project"
    const picked = await Menu.OpenAsync({
      anchorKey: "radar-scope",
      label: "Radar scope",
      align: "end",
      items: [
        { id: "session", title: "This session", checked: current === "session" },
        { id: "project", title: "Project", checked: current === "project" },
        { id: "project-all", title: "Project · all sessions", checked: current === "project-all" },
      ],
    })
    if (!sameScope(scope) || picked === current) return
    if (picked === "session" || picked === "project" || picked === "project-all")
      changeScope(picked)
  }

  /** The ⋯ menu: Open worker for the inspected session, and the idle filter. @param {any} view */
  function menuItems(view) {
    const session = view.s.mode === "flow" ? undefined : view.inspectorSession
    const hidden = view.d.visibility?.hidden ?? 0
    const showIdle = prefs().showIdle === true
    return [
      ...(session ? [{ id: "worker", title: "Open worker", icon: "square-arrow-top-right" }] : []),
      ...(hidden > 0 || showIdle
        ? [{ id: "idle", title: "Show idle sessions", checked: showIdle }]
        : []),
    ]
  }
  /** @param {any} view */
  async function openActions(view) {
    const scope = target
    const session = view.inspectorSession
    const picked = await Menu.OpenAsync({
      anchorKey: "radar-actions",
      label: "Radar actions",
      align: "end",
      items: menuItems(view),
    })
    if (!sameScope(scope)) return
    if (picked === "worker" && session) openWorker(session)
    if (picked === "idle") setShowIdle(prefs().showIdle !== true)
  }
  /** @param {any} session */
  async function openSessionMenu(session) {
    const scope = target
    const picked = await Menu.OpenAsync({
      anchorKey: "radar-session-actions",
      label: "Session actions",
      align: "end",
      items: [{ id: "worker", title: "Open worker", icon: "square-arrow-top-right" }],
    })
    if (sameScope(scope) && picked === "worker") openWorker(session)
  }
  /** @param {any} session */
  function openWorker(session) {
    if (!target) return
    const sessionID = session.nativeSessionID ?? session.sessionID
    if (surfaceMode && openSessionCallback) {
      openSessionCallback(sessionID, session.projectDirectory ?? target.directory)
      return
    }
    Tabs.Open({ server: target.server, sessionId: sessionID })
  }
  /** @param {string} taskID */
  function openTask(taskID) {
    if (!target) return
    if (surfaceMode) options.onOpenTask?.(taskID)
    else options.openTask?.(target, taskID)
  }
  /** @param {any} assignment */
  function openReview(assignment) {
    if (!target) return
    // A running attempt with no recorded work yet is read live (`reviewRequestForAttempt`).
    const live =
      !assignment.artifact && (assignment.state === "running" || assignment.state === "verifying")
    const open = {
      projectDirectory: assignment.projectDirectory ?? target.directory,
      taskID: assignment.taskID,
      reference: assignment.taskReference,
      request: {
        mode: live ? "live" : "attempt",
        attemptID: assignment.attemptID,
        ...(assignment.reviewFile ? { file: assignment.reviewFile } : {}),
      },
    }
    if (surfaceMode) options.onOpenReview?.(open)
    else options.openReview?.(target, open)
  }
  /** @param {string} label @param {string} value */
  function copy(label, value) {
    System.CopyText(value)
    copied = label
    changed.Fire()
  }

  Server.Connected.Connect((/** @type {boolean} */ up) => {
    if (online === up) return
    online = up
    changed.Fire()
  })
  Sessions.RoutedChanged.Connect((/** @type {any} */ session) => {
    // A global Dashboard Radar is deliberately sessionless. Its operator scope must not be
    // torn down whenever another native panel changes the host's routed session.
    if (surfaceMode) return
    // Host routing can briefly clear while a native menu or pane is open. The panel's owner
    // closes it explicitly when necessary; retain the current semantic scope during that gap.
    if (!session) return
    if (
      session?.id !== target?.id ||
      session?.serverId !== target?.server ||
      session?.directory !== target?.directory
    ) {
      clear()
      changed.Fire()
    }
  })
  Theme.Changed.Connect(() => changed.Fire())
  if (!surfaceMode)
    ctx.BindHotState(
      () => ({
        chosen,
        inspecting,
        mapSelectedID,
        flowSelection,
        flowTab,
        expanded: [...expanded],
      }),
      (state) => {
        if (!state || typeof state !== "object") return
        chosen = typeof state.chosen === "string" ? state.chosen : null
        inspecting = state.inspecting === true
        mapSelectedID = typeof state.mapSelectedID === "string" ? state.mapSelectedID : null
        flowSelection = state.flowSelection?.id ? state.flowSelection : null
        flowTab = state.flowTab === "models" ? "models" : "feed"
        for (const key of Array.isArray(state.expanded) ? state.expanded : []) expanded.add(key)
      },
    )

  // ---- Rendering. ----

  /** `.lazers-radar-header`: the one header for every view. @param {any} view */
  function header(view) {
    const m = view.m
    const data = view.d.data
    const chip = m.connectionStatus(data)
    const last = data.live?.observedAt
    const detail =
      String(chip.detail).replace(/ Last update .*$/, "") +
      (typeof last === "number" ? ` Last update ${clockSeconds(last)}.` : "")
    if (surfaceMode)
      return ui.row(
        {
          key: "radar-header",
          w: "full",
          minW: 0,
          h: HEADER_HEIGHT,
          pt: 12,
          pb: 8,
          px: view.inset,
          gap: metrics.headerGap,
          align: "center",
        },
        [
          ui.text("Radar", {
            role: "heading",
            size: metrics.title,
            weight: "semibold",
            color: "text-strong",
            noWrap: true,
          }),
          ui.box({ grow: 1, minW: 0 }),
          ui.row(
            {
              key: "radar-connection",
              role: "status",
              label: chip.word,
              help: detail,
              gap: 5,
              align: "center",
            },
            [
              ui.box({
                w: metrics.connectionDot,
                h: metrics.connectionDot,
                radius: metrics.connectionDot / 2,
                fill: chip.state === "live" ? "text-interactive" : "status-warning",
              }),
              ui.text(chip.word, {
                size: metrics.connection,
                color: chip.state === "live" ? "text-weak" : "status-warning",
                noWrap: true,
              }),
            ],
          ),
        ],
      )
    const p = prefs()
    const scope =
      p.scope === "session"
        ? "This session"
        : p.includeUnmanagedSessions
          ? "Project · all sessions"
          : "Project"
    const quiet = chip.state === "live"
    return ui.row(
      {
        key: "radar-header",
        w: "full",
        minW: 0,
        h: HEADER_HEIGHT,
        pt: 12,
        pb: 8,
        px: view.inset,
        gap: metrics.headerGap,
        align: "center",
      },
      [
        ui.text("Radar", {
          role: "heading",
          size: metrics.title,
          weight: "semibold",
          color: "text-strong",
          noWrap: true,
        }),
        ui.row(
          {
            key: "radar-views",
            role: "group",
            label: "Radar view",
            // A hairline and 2 of padding, as the tab list's border box.
            pad: 3,
            radius: metrics.viewRadius,
            border: "border-weak",
            borderWidth: 1,
          },
          VIEWS.map((item) => {
            const selected = view.s.mode === item.id
            return ui.row(
              {
                key: "radar-view:" + item.id,
                role: "tab",
                label: item.label + (selected ? ", selected" : ""),
                focusable: true,
                cursor: "pointer",
                minH: metrics.viewHeight,
                px: 9,
                radius: 5,
                align: "center",
                fill: selected ? "surface-hover" : undefined,
                hoverGroup: true,
                onPress: () => changeView(item.id),
              },
              [
                ui.text(item.label, {
                  size: metrics.body,
                  color: selected ? "text-strong" : "text-weak",
                  hoverGroupColor: "text-strong",
                  noWrap: true,
                }),
              ],
            )
          }),
        ),
        ui.box({ grow: 1, minW: 0 }),
        ui.row(
          {
            key: "radar-connection",
            role: "status",
            label: chip.word,
            help: detail,
            gap: 5,
            align: "center",
          },
          [
            ui.box({
              w: metrics.connectionDot,
              h: metrics.connectionDot,
              radius: metrics.connectionDot / 2,
              fill: quiet ? "text-interactive" : "status-warning",
            }),
            ui.text(chip.word, {
              size: metrics.connection,
              color: quiet ? "text-weak" : "status-warning",
              noWrap: true,
            }),
          ],
        ),
        ui.row(
          {
            key: "radar-scope",
            role: "button",
            label: "Radar scope: " + scope,
            focusable: true,
            cursor: "pointer",
            shrink: true,
            minW: 0,
            minH: metrics.pickerHeight,
            px: 6,
            gap: 5,
            radius: 6,
            align: "center",
            hover: "surface-hover",
            hoverGroup: true,
            menuTrigger: true,
            onPress: () => void chooseScope(),
          },
          [
            ui.text(scope, {
              size: metrics.body,
              color: "text-weak",
              hoverGroupColor: "text-strong",
              noWrap: true,
              truncate: true,
              shrink: true,
            }),
            ui.icon("chevron-down", { size: 12, color: "icon-weak" }),
          ],
        ),
        menuItems(view).length > 0
          ? kit.moreButton({
              key: "radar-actions",
              label: "Radar actions",
              onPress: () => void openActions(view),
            })
          : null,
      ],
    )
  }

  /** The loading, reconnect and failure states every LAZERS panel shares. @param {any} view */
  function status(view) {
    const data = view.d.data
    const waiting = data.loading && !data.live
    const elapsed = waiting && waitingSince ? Math.max(0, now - waitingSince) : 0
    const state = view.m.panelStatus(
      {
        subject: "live activity",
        hasContent: data.live !== undefined,
        loading: data.loading,
        disconnected: data.connection !== "connected",
        ...(data.readError ? { error: data.readError } : {}),
      },
      elapsed,
    )
    if (state.kind === "loading")
      return {
        dimmed: false,
        node: ui.col({ key: "radar-loading", w: "full", minW: 0, px: 16, py: 12, gap: 12 }, [
          ui.col(
            { w: "full", minW: 0, py: 6, gap: 14 },
            [72, 64, 81, 58, 76, 49, 68].map((width, index) =>
              ui.box({
                key: "bar:" + index,
                w: /** @type {`${number}%`} */ (`${width}%`),
                h: 8,
                radius: 4,
                fill: "surface-hover",
              }),
            ),
          ),
          ui.text(state.line, { role: "status", size: 12, tabular: true, color: "text-weak" }),
        ]),
      }
    if (state.kind === "reconnecting")
      return {
        dimmed: true,
        node: ui.row(
          {
            key: "radar-banner",
            role: "status",
            help: state.detail,
            w: "full",
            minW: 0,
            mb: 6,
            px: 10,
            py: 6,
            gap: 8,
            radius: 7,
            align: "center",
            border: "border-weak",
            borderWidth: 1,
            fill: "surface-1",
          },
          [
            ui.icon("status", { size: 16, color: "status-warning" }),
            ui.text(state.line + (data.asOf ? ` · as of ${clock(data.asOf)}` : ""), {
              grow: 1,
              w: 0,
              minW: 0,
              shrink: true,
              size: 12,
              color: "text-base",
              wrap: true,
            }),
          ],
        ),
      }
    if (state.kind === "failed")
      return {
        dimmed: false,
        node: ui.col({ key: "radar-failed", role: "alert", w: "full", minW: 0, pad: 16, gap: 10 }, [
          ui.text(state.line, { size: 13, color: "text-base", wrap: true, shrink: true }),
          state.detail
            ? ui.text(state.detail, {
                size: 11.5,
                mono: true,
                color: "text-weak",
                wrap: true,
                shrink: true,
                selectable: true,
              })
            : null,
        ]),
      }
    return { dimmed: false, node: null }
  }

  /** The session and assignment windows, and the way to the rows outside them. @param {any} view */
  function inventory(view) {
    const pages = view.d.data.inventory
    if (!pages) return null
    /** @param {number | "more"} count */
    const more = (count) => (count === "more" ? "more" : String(count))
    return ui.row(
      {
        key: "radar-inventory",
        role: "group",
        label: "Radar inventory pages",
        w: "full",
        minW: 0,
        gap: 12,
        wrap: true,
        align: "center",
      },
      ["sessions", "assignments"].map((name) => {
        const page = pages[name]
        return ui.row({ key: "radar-inventory:" + name, gap: 2, align: "center" }, [
          ui.text(
            `${name}: ${page.visible} shown · ${more(page.before)} before · ${more(page.after)} after`,
            { size: 12, tabular: true, color: "text-weak", noWrap: true },
          ),
          kit.textButton({
            key: "radar-inventory:" + name + ":previous",
            text: "Previous",
            label: `Previous ${name}`,
            size: 12,
            h: 22,
            px: 5,
            disabled: !page.before,
            color: page.before ? "text-base" : "text-weaker",
            onPress: () => page.move("previous"),
          }),
          kit.textButton({
            key: "radar-inventory:" + name + ":next",
            text: "Next",
            label: `Next ${name}`,
            size: 12,
            h: 22,
            px: 5,
            disabled: !page.after,
            color: page.after ? "text-base" : "text-weaker",
            onPress: () => page.move("next"),
          }),
        ])
      }),
    )
  }

  /** `.lazers-radar-summary`: running, needs you, failed, queued. @param {any} view */
  function summary(view) {
    const { m, d } = view
    if (view.s.mode === "map" || !d.live) return null
    // Flow's line leaves out the queue: it is about what is moving.
    const segments = view.s.mode === "flow" ? m.flowSegments(d.live) : m.monitorSegments(d.live)
    const hidden = d.visibility?.hidden ?? 0
    const showIdle = prefs().showIdle === true
    if (!(segments.length > 0 || hidden > 0 || showIdle)) return null
    return ui.row(
      { key: "radar-summary", w: "full", minW: 0, mb: 4, gap: 20, wrap: true, align: "center" },
      [
        ...segments.map((/** @type {any} */ segment) =>
          ui.row({ key: "segment:" + segment.word, gap: 4, align: "center" }, [
            ui.text(String(segment.count), {
              size: metrics.summary,
              weight: "medium",
              tabular: true,
              color: "text-strong",
              noWrap: true,
            }),
            ui.text(segment.word, { size: metrics.summary, color: "text-weak", noWrap: true }),
          ]),
        ),
        hidden > 0 || showIdle
          ? kit.textButton({
              key: "radar-idle-toggle",
              text: showIdle ? "Hide idle" : `${hidden} idle hidden`,
              color: view.narrow ? "text-weak" : "text-base",
              h: view.narrow ? 20 : 28,
              px: view.narrow ? 4 : 8,
              onPress: () => setShowIdle(!showIdle),
            })
          : null,
        view.s.mode === "flow" && d.flowModel && !view.narrow ? ui.box({ grow: 1, minW: 0 }) : null,
        view.s.mode === "flow" && d.flowModel && !view.narrow
          ? ui.row({ key: "radar-flows", gap: 4, align: "center" }, [
              ui.text(String(d.flowModel.flows), {
                size: metrics.summary,
                weight: "medium",
                tabular: true,
                color: "text-strong",
                noWrap: true,
              }),
              ui.text("flows / 2 min", { size: metrics.summary, color: "text-weak", noWrap: true }),
            ])
          : null,
      ],
    )
  }

  /** The list, the tree or the canvas of the chosen view. @param {View} host @param {any} view */
  function activity(host, view) {
    const { m, d, s } = view
    if (!d.live) return null
    const partial = Boolean(
      d.data.inventory &&
      Object.values(d.data.inventory).some((/** @type {any} */ page) => page.before || page.after),
    )
    const openTasks = () => (surfaceMode ? options.onOpenTasks?.() : Layout.OpenPanel("tasks"))
    if (s.mode === "map") {
      if (!d.map) return null
      // The canvas is rebuilt only for new rows, a new width or another selection.
      return host.Memo(
        "radar-map",
        [changedRows(d), view.canvasWidth, mapSelectedID, host.reducedMotion, themeVersion].join(
          "|",
        ),
        () =>
          renderRadarMap({
            models: m,
            map: d.map,
            width: view.canvasWidth,
            selectedID: mapSelectedID,
            reducedMotion: host.reducedMotion,
            onSelect: pressNode,
          }),
      )
    }
    if (s.mode === "flow") {
      const quiet = m.quietSentences(d.live, now)
      if (!d.flowModel || d.flowModel.quiet)
        return monitor.idle({
          key: "radar-flow-idle",
          heading: quiet.heading,
          lines: [
            quiet.line,
            partial ? "More sessions or assignments are outside these pages." : "",
            quiet.state,
          ],
          onOpenTasks: openTasks,
        })
      const pulseStatus =
        pulseShader && !host.reducedMotion ? ctx.services.Shaders.Status(pulseShader) : null
      return host.Memo(
        "radar-flow",
        [
          changedRows(d),
          view.canvasWidth,
          flowSelection ? flowSelection.kind + ":" + flowSelection.id : "",
          host.reducedMotion,
          themeVersion,
          pulseStatus,
        ].join("|"),
        () =>
          flow.renderFlowCanvas({
            models: m,
            model: d.flowModel,
            width: view.canvasWidth,
            selection: flowSelection,
            tools: view.tools,
            reducedMotion: host.reducedMotion,
            pulseShader: pulseStatus === "ready" || pulseStatus === "pending" ? pulseShader : null,
            pulseReady: pulseStatus === "ready",
            pulseColor: Theme.Resolve("text-strong"),
            onSelect: pressFlow,
          }),
      )
    }
    return monitor.renderMonitorList({
      models: m,
      live: d.live,
      groups: d.groups,
      visibility: d.visibility,
      sessionByID: d.sessionByID,
      activityOf: d.activityOf,
      now,
      narrow: view.narrow,
      muted: view.muted,
      showIdle: prefs().showIdle === true,
      partialInventory: partial,
      selectedSessionID: inspecting ? s.selectedSessionID : null,
      selectedCallID,
      stateOf: view.stateOf,
      callWhen: view.callWhen,
      clock: clockSeconds,
      onSelectSession: pressSession,
      onSelectLine: pressLine,
      onOpenTasks: openTasks,
    })
  }

  let themeVersion = 0
  Theme.Changed.Connect(() => themeVersion++)
  let rowsVersion = 0
  /** @type {unknown} */
  let rowsOf
  /**
   * Identity of the rows and of the five-second clock a canvas was derived from.
   * @param {any} d
   */
  function changedRows(d) {
    if (rowsOf !== d.live) {
      rowsOf = d.live
      rowsVersion++
    }
    return rowsVersion + ":" + d.modelNow + ":" + d.key
  }

  /** Everything the views read, gathered once per render. @param {PanelProps} props */
  function gather(props) {
    const m = models()
    const d = derive()
    const s = selection(d)
    const narrow = props.width > 0 && props.width <= 420
    const inset = narrow ? 12 : 16
    const muted = m.connectionStatus(d.data).state !== "live"
    /** The selected worker's attempt; undefined while loading, null without one. */
    const read = paneData.worker()
    /** @param {any} session */
    const attemptOf = (session) =>
      read && read.sessionID === session.sessionID ? read.attempt : undefined
    /**
     * One state word per session; a worker's task word is the one Tasks shows.
     * @param {any} session
     */
    const stateOf = (session) => m.workerState(session, attemptOf(session))
    const stale = d.data.stale && d.live
    const runningEnd = stale ? d.live.observedAt : now
    /**
     * A running call counts up as `0:42`; a finished call shows how long it took.
     * @param {any} line
     */
    const callElapsed = (line) => {
      if (line.startedAt === null) return ""
      if (line.current) return m.formatTimer(runningEnd - line.startedAt)
      return line.endedAt === null ? "" : m.formatDuration(line.endedAt - line.startedAt)
    }
    /**
     * In a session row a finished call reads as how long ago it ended.
     * @param {any} line
     */
    const callWhen = (line) =>
      line.current || line.endedAt === null ? callElapsed(line) : m.formatAge(now - line.endedAt)
    return {
      m,
      d,
      s,
      narrow,
      inset,
      muted,
      // The canvas fills the activity region, as the SVG filled its host: never under 240.
      canvasWidth: Math.max(240, Math.floor(props.width - 2 * (inset - 8))),
      bodyWidth: Math.max(0, props.width - 2 * inset),
      tools: kit.toolsHue(Theme.Resolve("text-interactive"), Theme.Resolve("status-danger")),
      attemptOf,
      stateOf,
      callElapsed,
      callWhen,
      // Map system nodes (Runtime, Checks, Queue, You) get a facts inspector, not a session.
      inspectorSession:
        s.mode === "map" && s.mapSelection?.sessionID === undefined ? undefined : s.selectedSession,
    }
  }

  /** The header line, actions and body of the details pane. @param {any} view */
  function pane(view) {
    const { m, d, s } = view
    if (s.mode === "flow") {
      const model = d.flowModel
      const shown = model !== undefined && !model.quiet
      if (!shown)
        return {
          disabled: true,
          empty: d.live ? m.quietSentences(d.live, now).heading : "Reading activity",
          header: null,
          actions: [],
          body: () => [kit.note("radar-flow-quiet", "No recent activity in this view.")],
        }
      const selected = flowSelection
      const label = !selected
        ? ""
        : selected.kind === "destination"
          ? (model.destinations.find((/** @type {any} */ dest) => dest.id === selected.id)?.name ??
            "")
          : (() => {
              const session = model.sessions.find(
                (/** @type {any} */ item) => item.sessionID === selected.id,
              )
              return session ? session.ref || session.role : ""
            })()
      return {
        disabled: false,
        empty: "",
        header: [
          flow.renderFlowTabs({
            feedCount: m.filterFeed(model, flowSelection).length,
            modelsCount: model.models.length,
            tab: flowTab,
            onTab: (/** @type {"feed" | "models"} */ next) => {
              flowTab = next
              openDetails()
              changed.Fire()
            },
          }),
        ],
        actions: flow.renderFlowActions({
          selection: flowSelection,
          selectionLabel: label,
          onClear: () => {
            flowSelection = null
            changed.Fire()
          },
        }),
        body: () => [
          flow.renderFlowBody({
            models: m,
            model,
            selection: flowSelection,
            now,
            tab: flowTab,
            narrow: view.narrow,
            tools: view.tools,
          }),
        ],
      }
    }
    const session = s.paneSession
    const lines = session ? d.callsOf(session.sessionID) : []
    const attempt = session ? view.attemptOf(session) : undefined
    const lastActivityAt = session ? (d.activityOf(session).lastActivityAt ?? null) : null
    const selectedLine = lines.find((/** @type {any} */ line) => line.id === selectedCallID)
    const state = {
      models: m,
      live: d.live,
      view: s.mode,
      muted: view.muted,
      paneSession: session,
      paneNode: s.paneNode,
      sessionByID: d.sessionByID,
      stateOf: view.stateOf,
      signalsOf: (/** @type {any} */ item) => m.workerSignals(view.attemptOf(item)),
      selectedLine,
      calls: m.recentCalls(lines),
      lastCall: session ? m.lastCall(lines) : undefined,
      idleText: session
        ? m.idleText(
            lastActivityAt,
            now,
            lines.some((/** @type {any} */ line) => line.current),
          )
        : undefined,
      stats: session
        ? m
            .workerStats({ live: d.live, session, attempt, now, lastActivityAt })
            .map((/** @type {any} */ stat) =>
              // The host formats recorded times in the person's zone and language.
              stat.label === "Started" && session.assignment
                ? { label: stat.label, value: startedText(session.assignment.startedAt) }
                : stat,
            )
        : [],
      lane: session ? m.workerLane(attempt, now) : undefined,
      sessionFiles: [
        ...new Set(
          lines.flatMap((/** @type {any} */ line) =>
            line.record?.fileTargets?.coverage === "observed"
              ? line.record.fileTargets.paths
              : line.detail && /^(read|view|edit|write|multiedit)$/i.test(line.tool)
                ? [line.detail]
                : [],
          ),
        ),
      ],
      sessionMessages: session
        ? (d.live?.flow ?? [])
            .filter(
              (/** @type {any} */ item) =>
                item.sessionID === session.sessionID && item.kind !== "tool-phase",
            )
            .toSorted(
              (/** @type {any} */ left, /** @type {any} */ right) =>
                right.observedAt - left.observedAt,
            )
        : [],
      older: paneData.older(),
      olderVersion,
      groupRead: paneData.group(m.scopedWorkload(d.live ?? { scope: { kind: "session" } })),
      groupSessions: (/** @type {string} */ nodeID) =>
        (d.map?.nodes ?? [])
          .filter(
            (/** @type {any} */ node) =>
              node.parent === nodeID && node.kind === "session" && node.sessionID,
          )
          .flatMap((/** @type {any} */ node) => {
            const item = d.sessionByID.get(node.sessionID)
            return item ? [{ node, session: item }] : []
          }),
      expanded,
      copied,
      bodyWidth: view.bodyWidth,
      tools: view.tools,
      clock,
      clockSeconds,
      callElapsed: view.callElapsed,
      onToggle: (/** @type {string} */ key) => {
        if (expanded.has(key)) expanded.delete(key)
        else expanded.add(key)
        changed.Fire()
      },
      onCopy: copy,
      onSelectLine: pressLine,
      onSelectNode: pressNode,
      onOlderRows: (/** @type {number} */ first) => paneData.followOlder(first),
      onOpenTask: (surfaceMode ? options.onOpenTask : options.openTask) ? openTask : undefined,
      onOpenTrajectory: (surfaceMode ? options.onOpenTrajectory : options.openTrajectory)
        ? (/** @type {string} */ taskID) => {
            if (!target) return
            if (surfaceMode) options.onOpenTrajectory?.(taskID)
            else options.openTrajectory?.(target, taskID)
          }
        : undefined,
      onOpenReview: (surfaceMode ? options.onOpenReview : options.openReview)
        ? openReview
        : undefined,
      onOpenWorker: openWorker,
      onSessionMenu: (/** @type {any} */ item) => void openSessionMenu(item),
    }
    return {
      disabled: false,
      empty: "No session selected",
      header: inspector.renderPaneHeader(state),
      actions: inspector.renderPaneActions(state),
      body: () => inspector.renderPaneBody(state),
    }
  }

  /** @param {View} host @param {PanelProps} props */
  function render(host, props) {
    const view = gather(props)
    const mode = view.s.mode
    const state = status(view)
    const open = details(mode)
    const described = pane(view)
    const canOpen = !described.disabled
    const isOpen = open.open && canOpen
    // The pane lives under the header: its body is a share of that height, never under 72 and
    // never leaving the top region less than 120 (`details-pane.ts`).
    const height = Math.max(0, props.height - HEADER_HEIGHT)
    const body = Math.round(
      Math.max(BODY_MIN, Math.min(Math.max(BODY_MIN, height - TOP_MIN), open.size * height)),
    )
    const top = ui.col(
      { key: "radar-pane-top", w: "full", grow: 1, minH: 0, minW: 0, scrollY: true },
      [
        ui.col({ key: "radar-top", w: "full", minW: 0, px: view.inset, gap: 8 }, [
          state.node,
          inventory(view),
          summary(view),
        ]),
        ui.col(
          {
            key: "radar-activity",
            role: "region",
            label:
              mode === "map"
                ? "Radar map"
                : mode === "flow"
                  ? "Radar flow"
                  : "Live session activity",
            w: "full",
            minW: 0,
            px: view.inset - 8,
            pb: 12,
            gap: metrics.activityGap,
            opacity: state.dimmed ? 0.62 : 1,
          },
          [activity(host, view)],
        ),
      ],
    )
    const bar = ui.row(
      {
        key: "radar-details-bar",
        w: "full",
        minW: 0,
        h: BAR_HEIGHT - 1,
        pl: 4,
        pr: 8,
        gap: 4,
        align: "center",
        fill: "bg-base",
      },
      [
        // `.lazers-details-chevron`: one chevron, turned half a circle while the pane is closed.
        // The host has no upward chevron of its own.
        ui.row(
          {
            key: "radar-details-toggle",
            role: "button",
            label: isOpen ? "Collapse details" : "Expand details",
            focusable: true,
            cursor: "pointer",
            disabled: !canOpen,
            w: 20,
            h: 24,
            center: true,
            radius: 4,
            hoverGroup: true,
            onPress: () => {
              saveDetails({ open: !open.open })
              sync()
            },
          },
          [
            ui.icon(isOpen ? "chevron-down" : "chevron-up", {
              size: 16,
              color: "text-weak",
              hoverGroupColor: "text-strong",
            }),
          ],
        ),
        ui.row(
          {
            key: "radar-details-header",
            grow: 1,
            w: 0,
            minW: 0,
            gap: 6,
            align: "center",
            clip: true,
          },
          described.header ?? [
            ui.text(described.empty, { size: 12.5, color: "text-weak", noWrap: true }),
          ],
        ),
        described.header
          ? ui.row({ key: "radar-details-actions", gap: 2, align: "center" }, described.actions)
          : null,
      ],
    )
    const paneBody = isOpen
      ? ui.col(
          {
            key: "radar-details-body",
            role: "region",
            label: "Details",
            w: "full",
            grow: 1,
            minH: 0,
            minW: 0,
            scrollY: true,
            px: view.inset,
            pt: 8,
            pb: 16,
            gap: metrics.inspectorGap,
            opacity: state.dimmed ? 0.62 : 1,
          },
          described.body(),
        )
      : null
    return ui.col({ key: "radar", w: "full", h: "full", minH: 0, minW: 0, fill: "bg-base" }, [
      header(view),
      isOpen
        ? ui.splitPane(
            {
              key: "radar-split",
              label: "Resize Radar details",
              dir: "vertical",
              w: "full",
              grow: 1,
              minH: 0,
              size: Math.max(TOP_MIN - BAR_HEIGHT, height - BAR_HEIGHT - body),
              minSize: TOP_MIN - BAR_HEIGHT,
              maxSize: Math.max(TOP_MIN - BAR_HEIGHT, height - BAR_HEIGHT - BODY_MIN),
              onResize: (event) => {
                if (typeof event.size !== "number" || height <= 0) return
                draggedSize = Math.max(
                  0.01,
                  Math.min(1, (height - BAR_HEIGHT - event.size) / height),
                )
                changed.Fire()
                if (sizeSaveQueued) return
                sizeSaveQueued = true
                task.delay(0.4, () => {
                  sizeSaveQueued = false
                  const size = draggedSize
                  draggedSize = undefined
                  if (size !== undefined && target) saveDetails({ size })
                  changed.Fire()
                })
              },
            },
            [
              top,
              ui.col({ w: "full", h: "full", minH: 0, minW: 0 }, [ui.divider(), bar, paneBody]),
            ],
          )
        : ui.col({ key: "radar-closed", w: "full", grow: 1, minH: 0, minW: 0 }, [
            top,
            ui.divider(),
            bar,
          ]),
    ])
  }

  /** The projections could not load or run: say so here and leave the rest of LAZERS working. */
  function failed() {
    return ui.col({ key: "radar", w: "full", h: "full", minH: 0, minW: 0, fill: "bg-base" }, [
      ui.col({ key: "radar-unavailable", role: "alert", w: "full", minW: 0, pad: 16, gap: 10 }, [
        ui.text("Radar could not start.", { size: 13, weight: "semibold", color: "text-strong" }),
        ui.text(modelsError, {
          size: 11.5,
          mono: true,
          color: "text-weak",
          wrap: true,
          shrink: true,
          selectable: true,
        }),
      ]),
    ])
  }

  if (surfaceMode) {
    return {
      /**
       * Open the operator-scoped Radar surface. The dashboard has no routed session, so the
       * operator target is carried by every stream request instead.
       * @param {{id?: string, server: string, directory: string}} scope
       * @param {{kind: "all" | "project", key?: string}} [nextOperatorTarget]
       */
      open(scope, nextOperatorTarget = { kind: "all" }) {
        if (!scope?.server || !scope.directory) return
        const next = {
          id: scope.id ?? "",
          server: scope.server,
          directory: scope.directory,
        }
        const same =
          target?.server === next.server &&
          target?.directory === next.directory &&
          JSON.stringify(operatorTarget ?? null) === JSON.stringify(nextOperatorTarget)
        if (!same) {
          clear()
          target = next
          operatorTarget = nextOperatorTarget
        }
        openStreams()
        onData()
      },
      close: clear,
      /** Select a task in the live operator projection once its worker row is present. */
      /** @param {string} taskID */
      select(taskID) {
        if (!target || typeof taskID !== "string" || !taskID) return
        pendingTaskID = taskID
        onData()
        changed.Fire()
      },
      version: () => changed.Version(),
      /** @param {View} host @param {{width: number, height: number}} size */
      render(host, size) {
        if (!target) return failed()
        /** @type {PanelProps} */
        const props = {
          active: true,
          sessionId: target.id,
          directory: target.directory,
          placement: "side",
          width: size.width,
          height: size.height,
        }
        try {
          if (modelsError) return failed()
          const draw = () => render(host, props)
          return typeof host.Memo === "function"
            ? host.Memo(
                "lazers-dashboard-radar",
                [changed.Version(), size.width, size.height, host.reducedMotion, host.dark].join(
                  ":",
                ),
                draw,
              )
            : draw()
        } catch (cause) {
          modelsError = cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)
          return failed()
        }
      },
    }
  }

  ctx.AddPanel({
    id: "radar",
    title: "Radar",
    description: "Live project activity and task health.",
    icon: "eye",
    width: 520,
    mobile: { title: "Radar", kind: "drawer", order: 20, icon: "eye" },
    onFocus: activate,
    onClose: (props) => {
      if (target?.id === props.sessionId) clear()
    },
    render: (view, props) => {
      // The panel reads for the session it shows. Leases dropped while it was hidden are opened
      // again here, and the clock restarts with it.
      if (
        props.active &&
        !modelsError &&
        (target?.id !== props.sessionId || (visible() && !monitorData.alive()))
      )
        task.defer(() => activate(props))
      else if (props.active && target && !tickQueued) task.defer(scheduleTick)
      return view.Memo(
        "lazers-radar:" + props.sessionId,
        [
          changed.Version(),
          // Preferences another window saved for this session reach this one's next frame.
          store?.Version() ?? 0,
          props.width,
          props.height,
          view.reducedMotion,
          view.dark,
        ].join(":"),
        () => {
          if (modelsError) return failed()
          try {
            return render(view, props)
          } catch (cause) {
            // A projection that throws on unexpected rows must not stop the panel drawing.
            modelsError = cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)
            return failed()
          }
        },
      )
    },
  })
  ctx.AddCommand({ id: "radar", title: "LAZERS: Radar", run: () => Layout.OpenPanel("radar") })

  /**
   * Show one task's worker: the project scope lists it whichever session asks.
   * @param {RadarScope} scope @param {string} id
   */
  return function openRadar(scope, id) {
    if (!scope.id || !scope.server || !scope.directory || !id) return
    if (
      target?.id !== scope.id ||
      target.server !== scope.server ||
      target.directory !== scope.directory
    ) {
      clear()
      target = scope
    }
    pendingTaskID = id
    save({ scope: "project" })
    update((draft) => {
      draft.diagnostics = false
    })
    Layout.OpenPanel("radar", { sessionId: scope.id })
    openStreams()
    onData()
  }
}

/** @typedef {{id: string, server: string, directory: string}} RadarScope */

/** @type {ReadonlyArray<{id: "monitor" | "map" | "flow", label: string}>} */
const VIEWS = [
  { id: "monitor", label: "Monitor" },
  { id: "map", label: "Map" },
  { id: "flow", label: "Flow" },
]
/** The header: 12 above, the 30 point view switch, 8 below. */
const HEADER_HEIGHT = 50
/** `details-pane.ts`: the header bar, the smallest body and the least the top region keeps. */
const BAR_HEIGHT = 32
const BODY_MIN = 72
const TOP_MIN = 120

/** @param {WindowContext} ctx @param {Parameters<typeof createRadar>[1]} [options] */
function registerRadar(ctx, options = {}) {
  return /** @type {(scope: RadarScope, id: string) => void} */ (createRadar(ctx, options))
}
/** @param {WindowContext} ctx @param {Parameters<typeof createRadar>[1]} [options] */
function createDashboardRadar(ctx, options = {}) {
  return /** @type {Exclude<ReturnType<typeof createRadar>, Function>} */ (
    createRadar(ctx, { ...options, surface: true })
  )
}
module.exports = { registerRadar, createDashboardRadar }
