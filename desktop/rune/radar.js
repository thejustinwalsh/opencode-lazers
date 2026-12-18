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
  const { Layout, Server, Sessions, Tabs, Theme } = ctx.services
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
  /** @type {any[]} */
  let items = []
  /** @type {Record<string, number>} */
  let counts = {}
  /** @type {import("../../src/tasks/contract").TaskDetail | undefined} */
  let selected
  /** @type {string | undefined} */
  let selectedID
  let error = ""
  let loading = false
  let request = 0
  let scopeMode = "project"
  let panelWidth = 0
  /** @type {any} */
  let live = {
    sessions: [],
    assignments: [],
    calls: [],
    journal: [],
    workload: undefined,
    scheduler: undefined,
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
        if (target !== scope) return
        if (source === "radar.sessions") live.sessions = rows
        else if (source === "radar.assignments") live.assignments = rows
        else if (source === "radar.nativeCalls") live.calls = rows
        else if (source === "radar.journal") live.journal = rows
        else if (source === "radar.workload") live.workload = rows[0]
        else if (source === "radar.scheduler") live.scheduler = rows[0]
        const assignments = live.assignments
        items = assignments.map((/** @type {any} */ item) => ({
          taskID: item.task_id,
          reference: item.reference,
          title: item.title,
          status: item.node_state,
          recordedState: item.state,
        }))
        counts = {
          open: live.workload?.queued ?? 0,
          running: assignments.filter((/** @type {any} */ item) =>
            ["preparing", "running", "verifying"].includes(item.state),
          ).length,
          review: assignments.filter((/** @type {any} */ item) => item.state === "review").length,
          failed: live.workload?.failed ?? 0,
          integrated: assignments.filter((/** @type {any} */ item) =>
            ["integrated", "incorporated"].includes(item.node_state),
          ).length,
        }
        changed.Fire()
      }
      const [sessions, assignments, calls, journal, workload, scheduler] = await Promise.all([
        streams.read(
          { scope, source: "radar.sessions", filter, window: 60, viewKey: panelWidth },
          onStreamChange,
        ),
        streams.read(
          { scope, source: "radar.assignments", filter, window: 60, viewKey: panelWidth },
          onStreamChange,
        ),
        streams.read(
          {
            scope,
            source: "radar.nativeCalls",
            filter: { ...filter, sessionID: scope.id },
            window: 80,
            viewKey: panelWidth,
          },
          onStreamChange,
        ),
        streams.read(
          { scope, source: "radar.journal", filter, window: 60, viewKey: panelWidth },
          onStreamChange,
        ),
        streams.read(
          { scope, source: "radar.workload", filter, window: 1, viewKey: panelWidth },
          onStreamChange,
        ),
        streams.read(
          { scope, source: "radar.scheduler", filter, window: 1, viewKey: panelWidth },
          onStreamChange,
        ),
      ])
      if (current !== request || task.signal.aborted) return
      live = {
        sessions,
        assignments,
        calls,
        journal,
        workload: workload[0],
        scheduler: scheduler[0],
      }
      items = /** @type {any[]} */ (assignments).map((/** @type {any} */ item) => ({
        taskID: item.task_id,
        reference: item.reference,
        title: item.title,
        status: item.node_state,
        recordedState: item.state,
      }))
      counts = {
        open: live.workload?.queued ?? 0,
        running: /** @type {any[]} */ (assignments).filter((/** @type {any} */ item) =>
          ["preparing", "running", "verifying"].includes(item.state),
        ).length,
        review: /** @type {any[]} */ (assignments).filter(
          (/** @type {any} */ item) => item.state === "review",
        ).length,
        failed: live.workload?.failed ?? 0,
        integrated: /** @type {any[]} */ (assignments).filter((/** @type {any} */ item) =>
          ["integrated", "incorporated"].includes(item.node_state),
        ).length,
      }
      if (selectedID) {
        const detail = await Server.RpcAsync(
          "lazers.tasks",
          "nativeDetail",
          { sessionID: scope.id, taskID: selectedID },
          { server: scope.server, directory: scope.directory, timeout: 12 },
        )
        if (current === request && detail.ok && detail.json && "output" in detail.json)
          selected = detail.json.output
      }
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
    items = []
    counts = {}
    selected = undefined
    selectedID = undefined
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
    selected = undefined
    void read()
  }

  function openTasks() {
    if (target && selectedID && options.openTask) return options.openTask(target, selectedID)
    Layout.OpenPanel("tasks")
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
      panelWidth = props.width
      if (props.active && target?.id !== props.sessionId) task.defer(() => activate(props))
      return view.Memo("lazers-radar:" + props.sessionId, String(changed.Version()), () => {
        const states = [
          ["Open", counts.open ?? 0, "text-strong"],
          ["Running", counts.running ?? counts.implementing ?? 0, "status-info"],
          ["Review", counts.review ?? counts.accepted ?? 0, "status-warning"],
          ["Failed", counts.failed ?? counts.exhausted ?? 0, "status-danger"],
          ["Integrated", counts.integrated ?? counts.incorporated ?? 0, "status-success"],
        ]
        return ui.col({ key: "radar", w: "full", h: "full", minH: 0, minW: 0, fill: "bg-base" }, [
          ui.row(
            { key: "radar-head", w: "full", px: 18, pt: 14, pb: 10, gap: 8, align: "center" },
            [
              ui.col({ grow: 1, minW: 0, gap: 2 }, [
                ui.text("Radar", { size: radarMetrics.body, weight: "semibold" }),
                ui.text("Project activity", { size: radarMetrics.note, color: "text-weak" }),
              ]),
              ui.button({
                text: "Refresh",
                variant: "ghost",
                disabled: loading,
                onPress: () => void read(),
              }),
              ui.button({
                text: scopeMode === "project" ? "Project" : "Session",
                variant: "ghost",
                onPress: () => {
                  streams.closeAll()
                  scopeMode = scopeMode === "project" ? "session" : "project"
                  void read()
                },
              }),
              ui.button({ text: "Tasks", variant: "outline", onPress: openTasks }),
            ],
          ),
          error
            ? ui.col(
                {
                  key: "radar-error",
                  mx: 16,
                  mb: 10,
                  px: 10,
                  py: 10,
                  gap: 6,
                  radius: 6,
                  fill: "surface-1",
                },
                [
                  ui.text("Radar could not load", {
                    size: 13,
                    weight: "semibold",
                    color: "status-danger",
                  }),
                  ui.text(error, { size: 12, color: "text-weak", wrap: true, shrink: true }),
                  ui.button({ text: "Retry", variant: "outline", onPress: () => void read() }),
                ],
              )
            : null,
          ui.row(
            { key: "radar-stats", w: "full", px: 16, pb: 12, gap: 6, wrap: true },
            states.map(([label, value, color]) =>
              ui.col(
                {
                  key: "stat-" + label,
                  grow: 1,
                  minW: 74,
                  px: 9,
                  py: 9,
                  gap: 3,
                  radius: 6,
                  fill: "surface-1",
                },
                [
                  ui.text(String(value), {
                    size: 18,
                    weight: "semibold",
                    color: /** @type {import("@opencode/ui").Color} */ (color),
                  }),
                  ui.text(label, { size: 11, color: "text-weak" }),
                ],
              ),
            ),
          ),
          ui.text("Recent project tasks", {
            key: "radar-section",
            size: 12,
            color: "text-weak",
            px: 18,
            pb: 6,
          }),
          live.sessions.length > 0
            ? ui.col({ key: "radar-sessions", w: "full", px: 16, pb: 10, gap: 4 }, [
                ui.text(scopeMode === "project" ? "Live sessions" : "Current session", {
                  size: 11,
                  color: "text-weak",
                }),
                ...live.sessions
                  .slice(0, 8)
                  .map((/** @type {any} */ session) => sessionRow(session)),
              ])
            : null,
          items.length === 0 && !loading
            ? ui.col({ key: "radar-empty", grow: 1, center: true, gap: 6 }, [
                ui.text("No recorded task activity", { size: 13, color: "text-weak" }),
                ui.text("Dispatch work from the Tasks panel.", { size: 12, color: "text-weak" }),
              ])
            : ui.listbox(
                {
                  key: "radar-list",
                  label: "Recent project tasks",
                  focusGroup: true,
                  w: "full",
                  grow: 1,
                  minH: 0,
                  gap: 0,
                },
                items
                  .slice(0, 100)
                  .map((item) =>
                    radarRow(item, selectedID === taskID(item), () => select(taskID(item))),
                  ),
              ),
          selected && selected.status === "found"
            ? ui.col(
                {
                  key: "radar-selection",
                  w: "full",
                  px: 16,
                  py: 10,
                  gap: 6,
                  border: "border-weak",
                  borderWidth: 1,
                  fill: "surface-1",
                },
                [
                  ui.text(selected.task.provenance.sessionID, {
                    size: 12,
                    mono: true,
                    color: "text-weak",
                  }),
                  ui.text(selected.task.proposal.objective, {
                    size: 13,
                    weight: "semibold",
                    wrap: true,
                    shrink: true,
                  }),
                  target && selectedID && options.openTask
                    ? ui.button({ text: "Open task", variant: "outline", onPress: openTasks })
                    : null,
                  /** @type {any} */ (selected).architectSessionID
                    ? ui.button({
                        text: "Open Architect session",
                        variant: "ghost",
                        onPress: () =>
                          openSession(/** @type {any} */ (selected).architectSessionID),
                      })
                    : null,
                ],
              )
            : null,
          live.journal.length > 0
            ? ui.col(
                { key: "radar-activity", w: "full", px: 16, py: 10, gap: 4, fill: "surface-1" },
                [
                  ...live.journal.slice(0, 12).map((/** @type {any} */ event) =>
                    ui.row(
                      {
                        key: "journal:" + String(event.change_id),
                        w: "full",
                        gap: 8,
                        align: "center",
                      },
                      [
                        ui.text(event.change_kind || event.source_kind || "update", {
                          size: 11,
                          grow: 1,
                          shrink: true,
                          noWrap: true,
                        }),
                        ui.text(event.status || "observed", {
                          size: 11,
                          color: event.status === "failed" ? "status-danger" : "text-weak",
                          noWrap: true,
                        }),
                      ],
                    ),
                  ),
                ],
              )
            : null,
        ])
      })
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

/** @param {import("../../src/tasks/contract").TaskSummary} item */
function taskID(item) {
  return String(item.taskID)
}

/** @param {any} session */
function sessionRow(session) {
  const state = session.pending_input
    ? "Needs input"
    : session.pending_permissions > 0 || session.pending_forms > 0
      ? "Waiting"
      : session.busy
        ? "Running"
        : session.outcome || "Idle"
  const color =
    state === "Running" ? "status-info" : state === "Needs input" ? "status-warning" : "text-weak"
  return ui.row(
    { key: "session:" + String(session.session_id), w: "full", gap: 8, py: 3, align: "center" },
    [
      ui.col({ w: 7, h: 7, radius: 4, fill: color }),
      ui.text(session.title || session.agent || session.session_id, {
        size: 12,
        grow: 1,
        shrink: true,
        noWrap: true,
      }),
      ui.text(state, { size: 11, color, noWrap: true }),
    ],
  )
}

/** @param {import("../../src/tasks/contract").TaskSummary} item @param {boolean} selected @param {() => void} onPress */
function radarRow(item, selected, onPress) {
  const state = String(item.status ?? item.recordedState ?? "unknown")
  const tone = ["integrated", "incorporated", "accepted"].includes(state)
    ? "status-success"
    : ["failed", "exhausted", "cancelled"].includes(state)
      ? "status-danger"
      : ["review", "verifying", "blocked"].includes(state)
        ? "status-warning"
        : "text-weak"
  return ui.option(
    {
      key: "radar-task:" + taskID(item),
      label: String(item.title || item.objective || taskID(item)),
      selected,
      onPress,
      direction: "row",
      w: "full",
      minH: 38,
      pl: 18,
      pr: 12,
      gap: 8,
      align: "center",
      fill: selected ? "surface-selected" : undefined,
      hover: "surface-hover",
      hoverTransition: "instant",
    },
    [
      ui.text(item.reference ? String(item.reference) : "", {
        size: 11,
        mono: true,
        color: "text-weak",
        w: 44,
        noWrap: true,
      }),
      ui.text(String(item.title || item.objective || "Untitled task"), {
        size: 12,
        grow: 1,
        shrink: true,
        noWrap: true,
      }),
      ui.text(state, { size: 11, color: tone, noWrap: true }),
    ],
  )
}

module.exports = { registerRadar }
