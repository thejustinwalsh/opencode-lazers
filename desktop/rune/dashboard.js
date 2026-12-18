// @ts-check
/* global task */

const ui = require("@opencode/ui")
const metrics = require("./ui-metrics").dashboard
const { createRadarStreamManager } = require("./radar-streams")

/**
 * Native Dashboard overview. The operator scope is the authoritative registry for this surface.
 * The view keeps that scope bounded to the projects returned by the server and lets the user
 * choose an individual project without booting unloaded locations.
 * @param {WindowContext} ctx
 * @param {{openTask?: (scope: {id: string, server: string, directory: string}, taskID: string) => void}} [options]
 */
function registerDashboard(ctx, options = {}) {
  const { Layout, Menu, Server, Servers, Sessions, Tabs, Theme } = ctx.services
  const changed = ctx.CreateSignal()
  const streams = createRadarStreamManager(ctx, {
    visible: () => {
      if (!target) return false
      const state = Layout.PanelState("dashboard", target.id)
      return state === undefined || state === "selected" || state === "visible"
    },
  })
  /** @type {any} */
  let target
  /** @type {any} */
  let scope
  let selectedProject = ""
  let selectedTab = "tasks"
  let loading = false
  let error = ""
  let request = 0
  let panelWidth = 0
  /** @type {any[]} */
  let activityTasks = []
  /** @type {any[]} */
  let activityAgents = []
  /** @type {any} */
  let selectedActivity

  function sessionTarget() {
    const session = Sessions.Routed()
    return session
      ? { id: session.id, server: session.serverId, directory: session.directory }
      : undefined
  }

  async function read() {
    const current = target
    if (!current) return
    const version = ++request
    loading = true
    error = ""
    changed.Fire()
    try {
      const result = await Server.RpcAsync(
        "lazers.streams",
        "operatorScope",
        { target: selectedProject ? { kind: "project", key: selectedProject } : { kind: "all" } },
        { server: current.server, directory: current.directory, timeout: 12 },
      )
      if (!result.ok || !result.json || !("output" in result.json))
        throw new Error(result.error || "The Dashboard registry is unavailable.")
      if (version !== request || task.signal.aborted) return
      scope = result.json.output
      if (
        selectedProject &&
        !scope.coverage.projects.some(
          (/** @type {any} */ project) => project.key === selectedProject,
        )
      )
        selectedProject = ""
      const operatorTarget = selectedProject
        ? { kind: "project", key: selectedProject }
        : { kind: "all" }
      const filter = { scope: { kind: "project", sessionID: current.id } }
      const onStreamChange = (/** @type {any[]} */ rows, /** @type {string} */ source) => {
        if (source === "radar.assignments") activityTasks = rows
        if (source === "radar.sessions") activityAgents = rows
        changed.Fire()
      }
      const [tasks, agents] = await Promise.all([
        streams.read(
          {
            scope: current,
            source: "radar.assignments",
            filter,
            operatorTarget,
            window: 80,
            viewKey: panelWidth,
          },
          onStreamChange,
        ),
        streams.read(
          {
            scope: current,
            source: "radar.sessions",
            filter,
            operatorTarget,
            window: 80,
            viewKey: panelWidth,
          },
          onStreamChange,
        ),
      ])
      if (version !== request || task.signal.aborted) return
      activityTasks = tasks
      activityAgents = agents
    } catch (cause) {
      if (version === request && !task.signal.aborted)
        error = cause instanceof Error ? cause.message : String(cause)
    } finally {
      if (version === request && !task.signal.aborted) {
        loading = false
        changed.Fire()
      }
    }
  }

  /** @param {any} props */
  function activate(props) {
    const next = sessionTarget()
    if (!next || next.id !== props.sessionId) return
    if (
      !target ||
      target.id !== next.id ||
      target.server !== next.server ||
      target.directory !== next.directory
    ) {
      target = next
      scope = undefined
      selectedProject = ""
    }
    void read()
  }

  function clear() {
    request++
    streams.closeAll()
    target = undefined
    scope = undefined
    loading = false
    error = ""
  }

  async function chooseProject() {
    if (!scope?.coverage?.projects) return
    const picked = await Menu.OpenAsync({
      anchorKey: "dashboard-project",
      label: "Dashboard project",
      items: [
        { id: "", title: "All projects", checked: !selectedProject },
        ...scope.coverage.projects.map((/** @type {any} */ project) => ({
          id: project.key,
          title: project.name,
          checked: project.key === selectedProject,
        })),
      ],
    })
    if (typeof picked !== "string") return
    streams.closeAll()
    selectedProject = picked
    void read()
  }

  Sessions.RoutedChanged.Connect((session) => {
    if (
      !session ||
      session.id !== target?.id ||
      session.serverId !== target?.server ||
      session.directory !== target?.directory
    ) {
      clear()
      changed.Fire()
    }
  })
  Servers.Changed.Connect(() => changed.Fire())
  Theme.Changed.Connect(() => changed.Fire())

  ctx.AddPanel({
    id: "dashboard",
    title: "Dashboard",
    description: "Live LAZERS project activity.",
    icon: "eye",
    width: 720,
    mobile: { title: "Dashboard", kind: "drawer", order: 5, icon: "eye" },
    onFocus: activate,
    onClose: (/** @type {any} */ props) => {
      if (target?.id === props.sessionId) clear()
    },
    render: (view, props) => {
      panelWidth = props.width
      if (props.active && target?.id !== props.sessionId) task.defer(() => activate(props))
      return view.Memo(
        "lazers-dashboard:" + props.sessionId,
        String(changed.Version()) + ":" + props.width,
        () => {
          const projects = scope?.coverage?.projects ?? []
          const serverName =
            Servers.List().find((server) => server.key === target?.server)?.name ??
            target?.server ??
            "No server"
          return ui.col(
            { key: "dashboard", w: "full", h: "full", minH: 0, minW: 0, fill: "bg-base" },
            [
              ui.row(
                {
                  key: "dashboard-toolbar",
                  w: "full",
                  px: 18,
                  py: 10,
                  gap: 8,
                  align: "center",
                  border: "border-weak",
                  borderWidth: 1,
                },
                [
                  ui.col({ grow: 1, minW: 0, gap: 2 }, [
                    ui.text("LAZERS Dashboard", { size: metrics.title, weight: "semibold" }),
                    ui.text(serverName, { size: metrics.small, color: "text-weak", noWrap: true }),
                  ]),
                  ui.button({
                    text: selectedProject ? projectName(projects, selectedProject) : "All projects",
                    variant: "ghost",
                    onPress: chooseProject,
                  }),
                  ui.button({
                    text: "Refresh",
                    variant: "ghost",
                    disabled: loading,
                    onPress: () => void read(),
                  }),
                ],
              ),
              ui.row(
                {
                  key: "dashboard-tabs",
                  w: "full",
                  px: 18,
                  gap: 16,
                  border: "border-weak",
                  borderWidth: 1,
                },
                [tabButton("Tasks", "tasks"), tabButton("Agents", "agents")],
              ),
              error
                ? ui.col(
                    {
                      key: "dashboard-error",
                      mx: 18,
                      mt: 12,
                      px: 10,
                      py: 10,
                      gap: 6,
                      radius: 6,
                      fill: "surface-1",
                    },
                    [
                      ui.text("Dashboard could not load", {
                        size: 13,
                        weight: "semibold",
                        color: "status-danger",
                      }),
                      ui.text(error, { size: 12, color: "text-weak", wrap: true, shrink: true }),
                      ui.button({ text: "Retry", variant: "outline", onPress: () => void read() }),
                    ],
                  )
                : null,
              loading && projects.length === 0
                ? ui.col({ key: "dashboard-loading", grow: 1, center: true, gap: 8 }, [
                    ui.loader({}),
                    ui.text("Loading project registry…", { size: 12, color: "text-weak" }),
                  ])
                : selectedTab === "tasks"
                  ? tasksView(projects, activityTasks, (taskRow) => {
                      selectedActivity = taskRow
                      changed.Fire()
                    })
                  : agentsView(projects, activityAgents, (agentRow) => {
                      selectedActivity = agentRow
                      changed.Fire()
                    }),
              selectedActivity
                ? activityInspector(selectedActivity, target, Layout, Tabs, options.openTask)
                : null,
            ],
          )
        },
      )
    },
  })
  ctx.AddTitlebarItem({
    id: "dashboard",
    show: () => ({
      label: "",
      title: "Open LAZERS Dashboard",
      icon: "eye",
      pressed: Boolean(scope),
    }),
    run: () => Layout.OpenPanel("dashboard"),
  })
  ctx.AddCommand({
    id: "dashboard",
    title: "LAZERS: Dashboard",
    run: () => Layout.OpenPanel("dashboard"),
  })

  /** @param {string} label @param {string} id */
  function tabButton(label, id) {
    return ui.button({
      text: label,
      variant: selectedTab === id ? "outline" : "ghost",
      h: metrics.tabHeight,
      onPress: () => {
        selectedTab = id
        changed.Fire()
      },
    })
  }
}

/** @param {any[]} projects @param {string} key */
function projectName(projects, key) {
  return projects.find((/** @type {any} */ project) => project.key === key)?.name ?? key
}

/** @param {any[]} projects */
/** @param {any[]} projects @param {any[]} rows @param {(row: any) => void} select */
function tasksView(projects, rows, select) {
  if (rows.length === 0 && projects.length === 0)
    return ui.col({ key: "dashboard-empty", grow: 1, center: true, gap: 6 }, [
      ui.text("No registered projects", { size: 13, color: "text-weak" }),
      ui.text("Load a project in OpenCode to see its activity.", { size: 12, color: "text-weak" }),
    ])
  return ui.col(
    {
      key: "dashboard-projects",
      w: "full",
      h: "full",
      minH: 0,
      scrollY: true,
      px: 18,
      py: 14,
      gap: 8,
    },
    [
      ui.text(rows.length ? "Active task attempts" : "Projects", { size: 12, color: "text-weak" }),
      ...(rows.length
        ? rows.slice(0, 80).map((/** @type {any} */ row) => activityTaskRow(row, select))
        : projects.map((/** @type {any} */ project) => projectCard(project))),
    ],
  )
}

/** @param {any} row @param {(row: any) => void} select */
function activityTaskRow(row, select) {
  const state = row.node_state || row.state || "unknown"
  const tone = ["failed", "exhausted"].includes(state)
    ? "status-danger"
    : ["verifying", "review"].includes(state)
      ? "status-warning"
      : "text-weak"
  return ui.option(
    {
      key: "dashboard-task:" + row.task_id,
      label: row.title || row.reference || row.task_id,
      direction: "row",
      w: "full",
      minH: 42,
      px: 10,
      gap: 8,
      radius: 6,
      hover: "surface-hover",
      hoverTransition: "instant",
      onPress: () => select(row),
    },
    [
      ui.text(row.reference || "", {
        size: 11,
        mono: true,
        w: 48,
        color: "text-weak",
        noWrap: true,
      }),
      ui.col({ grow: 1, minW: 0, gap: 2 }, [
        ui.text(row.title || row.task_id, { size: 12, shrink: true, noWrap: true }),
        ui.text(row.session_id || "", { size: 11, color: "text-weak", noWrap: true }),
      ]),
      ui.text(state, { size: 11, color: tone, noWrap: true }),
    ],
  )
}

/** @param {any} project */
function projectCard(project) {
  const loaded =
    project.loaded || project.checkouts.some((/** @type {any} */ checkout) => checkout.loaded)
  const checkout = project.checkouts.find((/** @type {any} */ item) => item.loaded)
  return ui.col(
    {
      key: "project:" + project.key,
      w: "full",
      px: 12,
      py: 10,
      gap: 6,
      radius: 6,
      fill: "surface-1",
    },
    [
      ui.row({ w: "full", gap: 8, align: "center" }, [
        ui.col({ w: 7, h: 7, radius: 4, fill: loaded ? "status-success" : "text-weak" }),
        ui.text(project.name || project.code, {
          size: 13,
          weight: "semibold",
          grow: 1,
          shrink: true,
          noWrap: true,
        }),
        ui.text(loaded ? "Loaded" : "Unavailable", {
          size: 11,
          color: loaded ? "status-success" : "text-weak",
        }),
      ]),
      ui.text(checkout?.directory || project.code, {
        size: 11,
        mono: true,
        color: "text-weak",
        wrap: true,
        shrink: true,
      }),
    ],
  )
}

/** @param {any[]} projects */
/** @param {any[]} projects @param {any[]} rows @param {(row: any) => void} select */
function agentsView(projects, rows, select) {
  const loaded = projects.flatMap((/** @type {any} */ project) =>
    project.checkouts.filter((/** @type {any} */ checkout) => checkout.loaded).map(() => project),
  )
  return ui.col(
    {
      key: "dashboard-agents",
      w: "full",
      h: "full",
      minH: 0,
      scrollY: true,
      px: 18,
      py: 14,
      gap: 8,
    },
    [
      ui.text(rows.length ? "Live agent sessions" : "Agent coverage", {
        size: 12,
        color: "text-weak",
      }),
      ...(rows.length
        ? rows.slice(0, 80).map((/** @type {any} */ row) => agentRow(row, select))
        : [
            ui.text(
              loaded.length
                ? "Loaded project locations are eligible for Architect, Implementor, Auditor and Verifier work."
                : "No loaded project locations are available.",
              { size: 13, wrap: true, shrink: true },
            ),
            ...loaded.map((/** @type {any} */ project) =>
              ui.row(
                {
                  key: "agent:" + project.key,
                  w: "full",
                  px: 10,
                  py: 8,
                  gap: 8,
                  radius: 6,
                  fill: "surface-1",
                },
                [
                  ui.text(project.name || project.code, { size: 12, grow: 1 }),
                  ui.text("Ready", { size: 11, color: "status-success" }),
                ],
              ),
            ),
          ]),
    ],
  )
}

/** @param {any} row @param {(row: any) => void} select */
function agentRow(row, select) {
  const state = row.pending_input
    ? "Needs input"
    : row.pending_permissions > 0 || row.pending_forms > 0
      ? "Waiting"
      : row.busy
        ? "Running"
        : row.outcome || "Idle"
  const tone =
    state === "Needs input" ? "status-warning" : state === "Running" ? "status-info" : "text-weak"
  return ui.option(
    {
      key: "dashboard-agent:" + row.session_id,
      label: row.title || row.agent || row.session_id,
      direction: "row",
      w: "full",
      minH: 42,
      px: 10,
      gap: 8,
      radius: 6,
      hover: "surface-hover",
      hoverTransition: "instant",
      onPress: () => select(row),
    },
    [
      ui.col({ grow: 1, minW: 0, gap: 2 }, [
        ui.text(row.title || row.agent || row.session_id, { size: 12, noWrap: true, shrink: true }),
        ui.text(row.route_model || "", { size: 11, color: "text-weak", noWrap: true }),
      ]),
      ui.text(state, { size: 11, color: tone, noWrap: true }),
    ],
  )
}

/** @param {any} row @param {any} target @param {any} Layout @param {any} Tabs @param {((scope: any, taskID: string) => void)=} openTask */
function activityInspector(row, target, Layout, Tabs, openTask) {
  const sessionID = row.session_id
  return ui.col(
    {
      key: "dashboard-inspector",
      w: "full",
      px: 16,
      py: 10,
      gap: 6,
      border: "border-weak",
      borderWidth: 1,
      fill: "surface-1",
    },
    [
      ui.row({ w: "full", align: "center", gap: 8 }, [
        ui.text(row.title || row.reference || row.agent || row.task_id || "Selection", {
          size: 13,
          weight: "semibold",
          grow: 1,
          shrink: true,
          noWrap: true,
        }),
        row.task_id && openTask
          ? ui.button({
              text: "Open task",
              variant: "outline",
              onPress: () => openTask(target, row.task_id),
            })
          : null,
        ui.button({
          text: "Open session",
          variant: "ghost",
          disabled: !sessionID,
          onPress: () =>
            sessionID &&
            target &&
            Tabs.Open({ server: target.server, sessionId: sessionID, directory: target.directory }),
        }),
      ]),
      ui.text(row.state || row.node_state || row.outcome || "Observed", {
        size: 11,
        color: "text-weak",
      }),
      ui.text(row.detail || row.node_reason || row.plan_reason || row.directory || "", {
        size: 12,
        color: "text-weak",
        wrap: true,
        shrink: true,
      }),
    ],
  )
}

module.exports = { registerDashboard }
