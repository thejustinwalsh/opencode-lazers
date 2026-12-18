// @ts-check
/* global task */

const ui = require("@opencode/ui")
const { createRadarStreamManager } = require("./radar-streams")
const radarMetrics = require("./ui-metrics").radar

/**
 * The Radar surface is a compact native view of the same durable task projection used by Tasks.
 * The older Solid panel joined several live streams and rendered an interactive graph. Rune does
 * not expose that SVG/stream host contract yet, so this view keeps the useful operational readout
 * bounded and honest: one project-scoped page, derived counts, and the selected task handoff.
 *
 * @param {WindowContext} ctx
 * @param {{openTask?: (scope: {id: string, server: string, directory: string}, taskID: string) => void}} [options]
 */
function registerRadar(ctx, options = {}) {
  const { Layout, Menu, Sessions, Tabs, Theme } = ctx.services
  const changed = ctx.CreateSignal()
  const streams = createRadarStreamManager(ctx, {
    visible: () => {
      if (!target) return false
      const state = Layout.PanelState("radar", target.id)
      return state === undefined || state === "selected" || state === "visible"
    },
  })
  /** @type {{id: string, server: string, directory: string} | undefined} */
  let target
  /** @type {string | undefined} */
  let selectedID
  /** @type {string | undefined} */
  let selectedSessionID
  let error = ""
  let loading = false
  let request = 0
  let scopeMode = "project"
  let radarView = "monitor"
  let flowTab = "feed"
  let monitorTab = "calls"
  /** @type {any} */
  let live = {
    sessions: [],
    assignments: [],
    calls: [],
    planEvents: [],
  }

  async function read() {
    const scope = target
    if (!scope) return
    const current = ++request
    loading = true
    error = ""
    changed.Fire()
    try {
      const filter = { scope: { kind: scopeMode, sessionID: scope.id } }
      const onStreamChange = (/** @type {any[]} */ rows, /** @type {string} */ source) => {
        if (target !== scope || current !== request) return
        if (source === "radar.sessions") live.sessions = rows
        else if (source === "radar.assignments") live.assignments = rows
        else if (source === "radar.nativeCalls") live.calls = rows
        else if (source === "radar.planEvents") live.planEvents = rows
        changed.Fire()
      }
      const [sessions, assignments, calls] = await Promise.all([
        streams.read({ scope, source: "radar.sessions", filter, window: 60 }, onStreamChange),
        streams.read({ scope, source: "radar.assignments", filter, window: 60 }, onStreamChange),
        streams.read(
          {
            scope,
            source: "radar.nativeCalls",
            filter: { ...filter, sessionID: selectedSessionID || scope.id },
            window: 80,
          },
          onStreamChange,
        ),
      ])
      /** @type {any[]} */
      let planEvents = []
      const selectedAssignment = /** @type {any[]} */ (assignments).find(
        (/** @type {any} */ item) => item.task_id === selectedID && item.plan_id,
      )
      if (selectedAssignment) {
        planEvents = await streams.read(
          {
            scope,
            source: "radar.planEvents",
            filter: {
              ...filter,
              planID: selectedAssignment.plan_id,
              taskID: selectedAssignment.task_id,
            },
            window: 80,
          },
          onStreamChange,
        )
      }
      if (current !== request || task.signal.aborted) return
      live = {
        sessions,
        assignments,
        calls,
        planEvents,
      }
      if (selectedID)
        selectedSessionID = /** @type {any[]} */ (assignments).find(
          (/** @type {any} */ item) => item.task_id === selectedID,
        )?.session_id
    } catch (cause) {
      if (current === request && !task.signal.aborted)
        error = cause instanceof Error ? cause.message : String(cause)
    } finally {
      if (current === request && !task.signal.aborted) {
        loading = false
        changed.Fire()
      }
    }
  }

  function clear() {
    request++
    streams.closeAll()
    target = undefined
    selectedID = undefined
    selectedSessionID = undefined
    error = ""
    loading = false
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
    }
    void read()
  }

  /** @param {string} id */
  function select(id) {
    selectedID = id
    selectedSessionID = live.assignments.find(
      (/** @type {any} */ item) => item.task_id === id,
    )?.session_id
    streams.closeAll()
    void read()
  }

  /** @param {string} id */
  function selectSession(id) {
    selectedSessionID = id
    selectedID = undefined
    streams.closeAll()
    void read()
  }

  async function chooseScope() {
    const picked = await Menu.OpenAsync({
      anchorKey: "radar-scope",
      label: "Radar scope",
      items: [
        { id: "session", title: "This session", checked: scopeMode === "session" },
        { id: "project", title: "Project", checked: scopeMode === "project" },
        { id: "all", title: "Project · all sessions", checked: scopeMode === "all" },
      ],
    })
    if (picked !== "session" && picked !== "project" && picked !== "all") return
    if (picked === scopeMode) return
    streams.closeAll()
    scopeMode = picked
    void read()
  }

  /** @param {string} id */
  function openSession(id) {
    if (target && id) Tabs.Open({ server: target.server, sessionId: id })
  }

  Sessions.RoutedChanged.Connect((/** @type {any} */ session) => {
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
      if (props.active && target?.id !== props.sessionId) task.defer(() => activate(props))
      return view.Memo(
        "lazers-radar:" + props.sessionId,
        String(changed.Version()) + ":" + props.width,
        () =>
          renderRadar(ui, {
            live,
            loading,
            error,
            scopeMode,
            selectedID,
            selectedSessionID,
            onView: (/** @type {string} */ mode) => {
              radarView = mode
              changed.Fire()
            },
            viewMode: radarView,
            flowTab,
            monitorTab,
            onMonitorTab: (/** @type {string} */ tab) => {
              monitorTab = tab
              changed.Fire()
            },
            onRefresh: () => void read(),
            onScope: () => void chooseScope(),
            onSelect: select,
            onSelectSession: selectSession,
            onFlowTab: (/** @type {string} */ tab) => {
              flowTab = tab
              changed.Fire()
            },
            onOpenTask: (/** @type {string} */ taskID) => {
              if (target && options.openTask) options.openTask(target, taskID)
              else Layout.OpenPanel("tasks")
            },
            onOpenSession: openSession,
            openTask: options.openTask,
            target,
          }),
      )
    },
  })
  ctx.AddCommand({ id: "radar", title: "LAZERS: Radar", run: () => Layout.OpenPanel("radar") })

  /** @param {{id: string, server: string, directory: string}} scope @param {string} id */
  return function openRadar(scope, id) {
    if (!scope.id || !scope.server || !scope.directory || !id) return
    clear()
    target = scope
    selectedID = id
    scopeMode = "project"
    Layout.OpenPanel("radar", { sessionId: scope.id })
    changed.Fire()
    return read()
  }
}

/** @param {typeof ui} view @param {any} state */
function renderRadar(view, state) {
  const live = state.live
  const sessions = Array.isArray(live.sessions) ? live.sessions : []
  const assignments = Array.isArray(live.assignments) ? live.assignments : []
  const calls = Array.isArray(live.calls) ? live.calls : []
  const planEvents = Array.isArray(live.planEvents) ? live.planEvents : []
  const activeStates = [
    "preparing",
    "running",
    "verifying",
    "review",
    "blocked",
    "held",
    "queued",
    "accepted",
  ]
  const visibleSessions = sessions.filter((/** @type {any} */ session) => {
    if (session.archived) return false
    if (state.scopeMode === "session") return session.session_id === state.target?.id
    if (state.scopeMode === "all") return true
    const assignment = assignments.find(
      (/** @type {any} */ item) => item.session_id === session.session_id,
    )
    return (
      session.session_id === state.target?.id ||
      session.busy ||
      session.pending_input ||
      session.pending_permissions > 0 ||
      session.pending_forms > 0 ||
      activeStates.includes(assignment?.state)
    )
  })
  const visibleSessionIDs = new Set(
    visibleSessions.map((/** @type {any} */ session) => session.session_id),
  )
  const visibleAssignments = assignments.filter(
    (/** @type {any} */ item) =>
      visibleSessionIDs.has(item.session_id) || item.task_id === state.selectedID,
  )
  const selectedTask = visibleAssignments.find(
    (/** @type {any} */ item) => item.task_id === state.selectedID,
  )
  const connection = state.error ? "Offline" : state.loading ? "Reconnecting" : "Live"
  const connectionTone = state.error
    ? "status-danger"
    : state.loading
      ? "status-warning"
      : "status-success"
  const header = view.row(
    {
      key: "radar-header",
      w: "full",
      wrap: true,
      px: 16,
      py: 8,
      gap: 6,
      align: "center",
      border: "border-weak",
      borderWidth: 1,
    },
    [
      view.text("Radar", { size: radarMetrics.body, weight: "semibold" }),
      view.row({ grow: 1, minW: 0, gap: 2, align: "center" }, [
        ...["monitor", "map", "flow"].map((/** @type {string} */ mode) =>
          view.button({
            key: "view:" + mode,
            text: mode[0].toUpperCase() + mode.slice(1),
            variant: state.viewMode === mode ? "outline" : "ghost",
            h: 26,
            onPress: () => state.onView(mode),
          }),
        ),
      ]),
      view.row({ gap: 4, align: "center" }, [
        view.col({ w: 7, h: 7, radius: 4, fill: connectionTone }),
        view.text(connection, { size: 11, color: connectionTone }),
      ]),
      view.button({
        key: "radar-scope",
        text:
          state.scopeMode === "session"
            ? "This session"
            : state.scopeMode === "all"
              ? "Project · all sessions"
              : "Project",
        variant: "ghost",
        h: radarMetrics.pickerHeight,
        onPress: state.onScope,
      }),
      view.button({
        text: "Refresh",
        variant: "ghost",
        h: 26,
        disabled: state.loading,
        onPress: state.onRefresh,
      }),
    ],
  )
  const content = state.error
    ? view.col({ key: "radar-error", grow: 1, center: true, gap: 8, px: 20 }, [
        view.text("Radar could not load", { size: 13, weight: "semibold", color: "status-danger" }),
        view.text(state.error, { size: 12, color: "text-weak", wrap: true, shrink: true }),
        view.button({ text: "Retry", variant: "outline", onPress: state.onRefresh }),
      ])
    : state.viewMode === "map"
      ? renderRadarMap(view, visibleSessions, visibleAssignments, state)
      : state.viewMode === "flow"
        ? renderRadarFlow(view, selectedTask, visibleAssignments, visibleSessions, {
            ...state,
            planEvents,
          })
        : renderRadarMonitor(view, visibleSessions, visibleAssignments, calls, state)
  return view.col({ key: "radar", w: "full", h: "full", minH: 0, minW: 0, fill: "bg-base" }, [
    header,
    content,
  ])
}

/** @param {any} session */
function radarRole(session) {
  const raw = String(session.role || session.agent || "session")
  const lower = raw.toLowerCase()
  if (lower.includes("architect")) return { label: "Architect", icon: "brain" }
  if (lower.includes("review") || lower.includes("audit") || lower.includes("verif"))
    return { label: "Reviewer", icon: "glasses" }
  if (
    lower.includes("implement") ||
    lower.includes("build") ||
    lower.includes("code") ||
    lower === "worker"
  )
    return { label: "Worker", icon: "code-slash" }
  return { label: raw.charAt(0).toUpperCase() + raw.slice(1), icon: "bubble-5" }
}

/** @param {typeof ui} view @param {any[]} sessions @param {any[]} assignments @param {any[]} calls @param {any} state */
function renderRadarMonitor(view, sessions, assignments, calls, state) {
  const rows = sessions.slice(0, 60).map((/** @type {any} */ session) => {
    const assignment = assignments.find(
      (/** @type {any} */ item) => item.session_id === session.session_id,
    )
    const role = radarRole(session)
    const title = session.title || ""
    const model =
      session.route_model ||
      (assignment?.model && (assignment.model.model || assignment.model.name)) ||
      ""
    const when = session.pending_input
      ? "Needs input"
      : session.busy
        ? "Running"
        : session.outcome || "Idle"
    const tone = session.pending_input
      ? "status-warning"
      : session.busy
        ? "status-info"
        : "text-weak"
    return view.row(
      {
        key: "monitor:" + session.session_id,
        w: "full",
        minH: radarMetrics.sessionHeight,
        px: 10,
        gap: 8,
        radius: radarMetrics.sessionRadius,
        align: "center",
        fill: state.selectedSessionID === session.session_id ? "surface-selected" : undefined,
        hover: "surface-hover",
        onPress: () =>
          assignment?.task_id
            ? state.onSelect(assignment.task_id)
            : state.onSelectSession(session.session_id),
      },
      [
        view.icon(role.icon, {
          w: radarMetrics.sessionIcon,
          h: radarMetrics.sessionIcon,
          color: tone,
        }),
        view.col({ grow: 1, minW: 0, gap: 1 }, [
          view.row({ w: "full", gap: 5, align: "center" }, [
            view.text(role.label, {
              size: radarMetrics.sessionRole,
              weight: "semibold",
              color: "text-base",
              noWrap: true,
            }),
            title
              ? view.text(title, {
                  size: radarMetrics.sessionModel,
                  color: "text-weak",
                  noWrap: true,
                  shrink: true,
                })
              : null,
          ]),
          assignment
            ? view.text(assignment.reference || assignment.task_id, {
                size: radarMetrics.sessionModel,
                color: "text-weak",
                noWrap: true,
                shrink: true,
              })
            : null,
        ]),
        view.text([model, when].filter(Boolean).join(" · "), {
          size: radarMetrics.sessionWhen,
          color: tone,
          noWrap: true,
        }),
      ],
    )
  })
  const selectedAssignment = assignments.find(
    (/** @type {any} */ item) =>
      item.task_id === state.selectedID || item.session_id === state.selectedSessionID,
  )
  const selectedSession = sessions.find(
    (/** @type {any} */ item) => item.session_id === state.selectedSessionID,
  )
  const selectedCalls = state.selectedSessionID
    ? calls
        .filter((/** @type {any} */ call) => call.session_id === state.selectedSessionID)
        .slice(0, 8)
    : []
  const files = [
    ...new Set(
      calls
        .filter(
          (/** @type {any} */ call) =>
            call.session_id === state.selectedSessionID &&
            /^(read|view|edit|write|multiedit)$/i.test(call.tool || "") &&
            call.detail,
        )
        .map((/** @type {any} */ call) => String(call.detail)),
    ),
  ]
  const inspector = selectedSession
    ? view.col(
        {
          key: "monitor-inspector",
          w: "full",
          maxH: 220,
          scrollY: true,
          px: 12,
          py: 9,
          gap: 4,
          border: "border-weak",
          borderWidth: 1,
          fill: "surface-1",
        },
        [
          view.row({ w: "full", gap: 8, align: "center" }, [
            view.text(selectedAssignment?.reference || radarRole(selectedSession).label, {
              size: radarMetrics.nodeTitle,
              mono: Boolean(selectedAssignment),
              color: "text-base",
              grow: 1,
            }),
            view.text(selectedSession.busy ? "Running" : selectedSession.outcome || "Idle", {
              size: radarMetrics.nodeSub,
              color: selectedSession.busy ? "status-info" : "text-weak",
            }),
            view.button({
              text: "Open session",
              variant: "ghost",
              h: radarMetrics.pickerHeight,
              onPress: () => state.onOpenSession(selectedSession.session_id),
            }),
            selectedAssignment && state.openTask
              ? view.button({
                  text: "Open task",
                  variant: "ghost",
                  h: radarMetrics.pickerHeight,
                  onPress: () => state.onOpenTask(selectedAssignment.task_id),
                })
              : null,
          ]),
          view.text(
            selectedAssignment?.title || selectedSession.route_model || selectedSession.title || "",
            { size: radarMetrics.body, color: "text-weak", noWrap: true, shrink: true },
          ),
          view.row({ gap: 4, align: "center" }, [
            view.button({
              key: "radar-monitor-calls",
              text: "Calls",
              variant: state.monitorTab === "calls" ? "outline" : "ghost",
              h: radarMetrics.inspectorTab,
              onPress: () => state.onMonitorTab("calls"),
            }),
            view.button({
              key: "radar-monitor-files",
              text: `Files (${files.length})`,
              variant: state.monitorTab === "files" ? "outline" : "ghost",
              h: radarMetrics.inspectorTab,
              onPress: () => state.onMonitorTab("files"),
            }),
          ]),
          state.monitorTab === "files"
            ? view.col(
                { gap: 3 },
                files.length
                  ? files.slice(0, 20).map((file) =>
                      view.text(file, {
                        key: file,
                        size: radarMetrics.note,
                        mono: true,
                        wrap: true,
                        shrink: true,
                      }),
                    )
                  : [
                      view.text("No files recorded in this activity window", {
                        size: radarMetrics.note,
                        color: "text-weak",
                      }),
                    ],
              )
            : selectedCalls.length
              ? view.col(
                  { w: "full", gap: 2 },
                  selectedCalls.map((/** @type {any} */ call) =>
                    view.row({ key: "call:" + call.id, w: "full", gap: 8, align: "center" }, [
                      view.text(call.tool || "Tool", {
                        size: radarMetrics.sessionModel,
                        color: "text-weak",
                        w: 90,
                        noWrap: true,
                      }),
                      view.text(call.detail || call.status || "observed", {
                        size: radarMetrics.sessionModel,
                        grow: 1,
                        shrink: true,
                        noWrap: true,
                      }),
                      view.text(call.status || "", {
                        size: radarMetrics.sessionModel,
                        color: call.status === "failed" ? "status-danger" : "text-weak",
                        noWrap: true,
                      }),
                    ]),
                  ),
                )
              : null,
        ],
      )
    : view.col(
        {
          key: "monitor-inspector-empty",
          w: "full",
          minH: radarMetrics.inspectorTab,
          px: 12,
          py: 7,
          justify: "center",
        },
        [view.text("No session selected", { size: radarMetrics.note, color: "text-weak" })],
      )
  return view.col(
    {
      key: "monitor",
      w: "full",
      grow: 1,
      minH: 0,
      px: 12,
      py: 10,
      gap: radarMetrics.activityGap,
    },
    [
      view.col(
        {
          key: "monitor-list",
          w: "full",
          grow: 1,
          minH: 0,
          scrollY: true,
          gap: radarMetrics.activityGap,
        },
        rows.length
          ? rows
          : [
              view.col({ grow: 1, center: true, gap: 6 }, [
                view.text("No tracked sessions", { size: radarMetrics.body, color: "text-weak" }),
                view.text("Radar will show workers when runtime activity is recorded.", {
                  size: radarMetrics.note,
                  color: "text-weak",
                }),
              ]),
            ],
      ),
      inspector,
    ],
  )
}

/** @param {typeof ui} view @param {any[]} sessions @param {any[]} assignments @param {any} state */
function renderRadarMap(view, sessions, assignments, state) {
  const architects = sessions.filter(
    (/** @type {any} */ session) =>
      session.role === "architect" ||
      String(session.agent || "")
        .toLowerCase()
        .includes("architect"),
  )
  /** @type {Array<[string, any[]]>} */
  const groups = [
    [
      "Runtime",
      assignments.filter((/** @type {any} */ item) =>
        ["preparing", "running"].includes(item.state),
      ),
    ],
    ["Checks", assignments.filter((/** @type {any} */ item) => item.state === "verifying")],
    [
      "Waiting",
      assignments.filter((/** @type {any} */ item) =>
        ["blocked", "held", "queued"].includes(item.state),
      ),
    ],
  ]
  /** @param {string} key @param {string} title @param {string | undefined} sub @param {any} tone @param {(() => void) | undefined} [onPress] */
  const node = (key, title, sub, tone, onPress) =>
    view.col(
      {
        key,
        w: 140,
        minH: 50,
        maxW: 140,
        px: 10,
        py: 8,
        gap: 2,
        radius: 7,
        border: tone,
        borderWidth: 1,
        fill: "surface-1",
        align: "start",
        onPress,
      },
      [
        view.text(title, {
          size: radarMetrics.nodeTitle,
          weight: "semibold",
          wrap: true,
          shrink: true,
        }),
        sub
          ? view.text(sub, {
              size: radarMetrics.nodeSub,
              color: "text-weak",
              wrap: true,
              shrink: true,
            })
          : null,
      ],
    )
  /** @param {string} key */
  const connector = (key) => view.col({ key, w: 1, h: 14, fill: "border-weak" })
  const children = []
  children.push(node("map:you", "You", "Current project scope", "border-weak"))
  if (architects[0])
    children.push(
      connector("edge:you-architect"),
      node(
        "map:architect",
        "Architect",
        architects[0].busy ? "Running" : "Idle",
        architects[0].busy ? "status-info" : "border-weak",
        () => state.onOpenSession(architects[0].session_id),
      ),
    )
  for (const [label, rows] of groups) {
    if (!rows.length) continue
    children.push(
      connector("edge:" + label),
      node(
        "map:" + label,
        label,
        rows.length + " tracked",
        rows.some((/** @type {any} */ item) => item.state === "running")
          ? "status-info"
          : "border-weak",
      ),
    )
    const branches = rows
      .slice(0, 8)
      .map((/** @type {any} */ row) =>
        view.col({ key: "branch:" + row.task_id, align: "center", gap: 4 }, [
          connector("line:" + row.task_id),
          node(
            "map-task:" + row.task_id,
            row.reference || row.title || row.task_id,
            row.state || row.node_state || "",
            row.state === "failed" ? "status-danger" : "border-weak",
            () => state.onSelect(row.task_id),
          ),
        ]),
      )
    children.push(
      view.col({ key: "rail:" + label, w: "full", maxW: 420, gap: 0 }, [
        view.col({ w: "full", h: 1, fill: "border-weak" }),
        view.row({ w: "full", gap: 8, wrap: true, justify: "center", align: "start" }, branches),
      ]),
    )
  }
  const selected = assignments.find((/** @type {any} */ item) => item.task_id === state.selectedID)
  if (selected)
    children.push(
      view.col(
        {
          key: "map-inspector",
          w: "full",
          maxW: 420,
          mt: 8,
          px: 12,
          py: 8,
          gap: 3,
          border: "border-weak",
          borderWidth: 1,
          fill: "surface-1",
        },
        [
          view.row({ w: "full", gap: 8, align: "center" }, [
            view.text(selected.reference || selected.task_id, {
              size: radarMetrics.nodeTitle,
              mono: true,
              grow: 1,
            }),
            view.text(selected.state || selected.node_state || "", {
              size: radarMetrics.nodeSub,
              color: "text-weak",
            }),
            state.openTask
              ? view.button({
                  text: "Open task",
                  variant: "ghost",
                  h: radarMetrics.pickerHeight,
                  onPress: () => state.onOpenTask(selected.task_id),
                })
              : null,
          ]),
          view.text(selected.title || "", {
            size: radarMetrics.note,
            color: "text-weak",
            noWrap: true,
            shrink: true,
          }),
        ],
      ),
    )
  return view.col(
    {
      key: "map",
      w: "full",
      grow: 1,
      minH: 0,
      scrollY: true,
      px: 24,
      py: 14,
      gap: 4,
      align: "center",
    },
    children.length
      ? children
      : [
          view.col({ grow: 1, center: true }, [
            view.text("No mapped activity", { size: radarMetrics.body, color: "text-weak" }),
          ]),
        ],
  )
}

/** @param {typeof ui} view @param {any} selectedTask @param {any[]} assignments @param {any[]} sessions @param {any} state */
function renderRadarFlow(view, selectedTask, assignments, sessions, state) {
  const task =
    selectedTask ||
    assignments.find((/** @type {any} */ item) => item.session_id === state.selectedSessionID) ||
    assignments[0]
  const session =
    sessions.find(
      (/** @type {any} */ item) =>
        item.session_id === (task?.session_id || state.selectedSessionID),
    ) || sessions[0]
  if (!session && !task)
    return view.col({ key: "flow-empty", grow: 1, center: true, gap: 6 }, [
      view.text("No tracked sessions", { size: radarMetrics.body, color: "text-weak" }),
      view.text("Flow will show recorded sessions and model activity.", {
        size: radarMetrics.note,
        color: "text-weak",
      }),
    ])
  const current =
    task?.state || task?.node_state || (session?.busy ? "running" : session?.outcome || "idle")
  const events = task && Array.isArray(state.planEvents) ? state.planEvents : []
  const model =
    task && typeof task.model === "string"
      ? task.model
      : task?.model?.model || task?.model?.name || session?.route_model || "Model not recorded"
  const sessionID = task?.session_id || session?.session_id
  const calls = Array.isArray(state.live?.calls)
    ? state.live.calls
        .filter((/** @type {any} */ call) => call.session_id === sessionID)
        .slice(0, 12)
    : []
  const feed =
    state.flowTab === "models"
      ? [
          view.row({ key: "model-row", w: "full", gap: 8, align: "center" }, [
            view.text(model, { size: radarMetrics.body, grow: 1, noWrap: true, shrink: true }),
            view.text((task?.tool_count ?? calls.length) + " calls", {
              size: radarMetrics.note,
              color: "text-weak",
            }),
          ]),
        ]
      : calls.length
        ? calls.map((/** @type {any} */ call) =>
            view.row({ key: "flow-call:" + call.id, w: "full", gap: 8, align: "center" }, [
              view.text(call.tool || "Tool", {
                size: radarMetrics.sessionModel,
                color: "text-weak",
                w: 90,
                noWrap: true,
              }),
              view.text(call.detail || call.status || "observed", {
                size: radarMetrics.sessionModel,
                grow: 1,
                shrink: true,
                noWrap: true,
              }),
              view.text(call.status || "", {
                size: radarMetrics.sessionModel,
                color: call.status === "failed" ? "status-danger" : "text-weak",
                noWrap: true,
              }),
            ]),
          )
        : [
            view.text("No tool activity recorded in this window.", {
              size: radarMetrics.note,
              color: "text-weak",
            }),
          ]
  const flowRows = sessions.map((/** @type {any} */ item) => {
    const assignment = assignments.find(
      (/** @type {any} */ candidate) => candidate.session_id === item.session_id,
    )
    const role = radarRole(item)
    const itemModel =
      typeof assignment?.model === "string"
        ? assignment.model
        : assignment?.model?.model ||
          assignment?.model?.name ||
          item.route_model ||
          "Model not recorded"
    const itemState =
      assignment?.state ||
      assignment?.node_state ||
      (item.busy ? "running" : item.outcome || "idle")
    return view.row(
      { key: "flow-session:" + item.session_id, w: "full", gap: 10, align: "center" },
      [
        view.col(
          {
            w: "45%",
            minH: 58,
            px: 10,
            py: 8,
            gap: 2,
            radius: 7,
            border: state.selectedSessionID === item.session_id ? "status-info" : "border-weak",
            borderWidth: 1,
            fill: state.selectedSessionID === item.session_id ? "surface-selected" : "surface-1",
            onPress: () =>
              assignment?.task_id
                ? state.onSelect(assignment.task_id)
                : state.onSelectSession(item.session_id),
          },
          [
            view.row({ w: "full", gap: 5, align: "center" }, [
              view.icon(role.icon, {
                size: radarMetrics.sessionIcon,
                color: item.busy ? "status-info" : "icon-weak",
              }),
              view.text(role.label, {
                size: radarMetrics.sessionRole,
                weight: "semibold",
                noWrap: true,
              }),
              item.title
                ? view.text(item.title, {
                    size: radarMetrics.sessionModel,
                    color: "text-weak",
                    noWrap: true,
                    shrink: true,
                  })
                : null,
            ]),
            view.text(assignment?.reference || item.session_id, {
              size: radarMetrics.sessionModel,
              color: "text-weak",
              noWrap: true,
              shrink: true,
            }),
            view.text(itemState, {
              size: radarMetrics.sessionWhen,
              color: itemState === "failed" ? "status-danger" : "text-weak",
              noWrap: true,
            }),
          ],
        ),
        view.col({ w: 24, h: 1, fill: "border-weak" }),
        view.col({ grow: 1, minW: 0, gap: 3 }, [
          view.text("MODELS", {
            size: radarMetrics.nodeSub,
            color: "text-weak",
            weight: "semibold",
          }),
          view.text(itemModel, {
            size: radarMetrics.body,
            color: "text-base",
            noWrap: true,
            shrink: true,
          }),
        ]),
      ],
    )
  })
  return view.col({ key: "flow", w: "full", grow: 1, minH: 0, px: 16, py: 14, gap: 8 }, [
    view.col(
      { key: "flow-graph", w: "full", grow: 1, minH: 0, scrollY: true, gap: 8 },
      flowRows.length
        ? flowRows
        : [
            view.col({ grow: 1, center: true }, [
              view.text("No tracked sessions", { size: radarMetrics.body, color: "text-weak" }),
            ]),
          ],
    ),
    view.row(
      { w: "full", gap: 2, border: "border-weak", borderWidth: 1, px: 2, py: 2, align: "center" },
      [
        view.button({
          text: "Feed",
          variant: state.flowTab === "feed" ? "outline" : "ghost",
          h: radarMetrics.inspectorTab,
          onPress: () => state.onFlowTab("feed"),
        }),
        view.button({
          text: "Models",
          variant: state.flowTab === "models" ? "outline" : "ghost",
          h: radarMetrics.inspectorTab,
          onPress: () => state.onFlowTab("models"),
        }),
        view.text(current, { size: radarMetrics.note, color: "text-weak", grow: 1 }),
      ],
    ),
    view.col(
      {
        key: "flow-inspector",
        w: "full",
        maxH: 180,
        minH: radarMetrics.inspectorTab,
        scrollY: true,
        gap: 3,
      },
      [
        ...feed,
        events.length
          ? view.col({ key: "flow-events", w: "full", gap: 3 }, [
              view.text("Observed transitions", { size: radarMetrics.note, color: "text-weak" }),
              ...events.slice(-12).map((/** @type {any} */ event) =>
                view.row({ key: "event:" + event.id, w: "full", gap: 6, align: "center" }, [
                  view.text(event.from_state || "·", {
                    size: radarMetrics.sessionModel,
                    color: "text-weak",
                    noWrap: true,
                  }),
                  view.col({ w: 14, h: 1, fill: "border-weak" }),
                  view.text(event.to_state || event.event || "·", {
                    size: radarMetrics.sessionModel,
                    grow: 1,
                    shrink: true,
                    noWrap: true,
                  }),
                  view.text(event.event || "", {
                    size: radarMetrics.nodeSub,
                    color: "text-weak",
                    noWrap: true,
                  }),
                ]),
              ),
            ])
          : null,
        view.row({ w: "full", gap: 8, align: "center" }, [
          view.text(sessionID || "", {
            size: radarMetrics.sessionModel,
            mono: true,
            color: "text-weak",
            grow: 1,
          }),
          task?.artifact
            ? view.text("Artifact " + task.artifact, {
                size: radarMetrics.nodeSub,
                mono: true,
                color: "text-weak",
                noWrap: true,
              })
            : null,
          task && state.openTask
            ? view.button({
                text: "Open task",
                variant: "ghost",
                h: radarMetrics.pickerHeight,
                onPress: () => state.onOpenTask(task.task_id),
              })
            : null,
        ]),
      ],
    ),
  ])
}

module.exports = { registerRadar }
