// @ts-check
/* global task */

const ui = require("@opencode/ui")
const { createDashboardRadar } = require("./radar")
const { createDashboardTasks } = require("./dashboard-tasks")
const { createDashboardModels } = require("./models")
const { createRadarStreamManager } = require("./radar-streams")

/** @typedef {{id: string, server: string, directory: string}} Endpoint */
/** @typedef {import("../../src/projects/operator-contract").OperatorScope} OperatorScope */
/** @typedef {import("../../src/projects/operator-contract").OperatorTarget} OperatorTarget */
/** @typedef {{split?: number, tab?: "tasks"|"models"}} Preferences */
/** @typedef {{server: string, scope: Record<string,string>, views: Record<string,Preferences>}} Saved */

/** The global Dashboard owns an operator connection, independent of the routed session.
 * Its primary region is the same Radar Flow used in the session panel, with Tasks and Agents as
 * companion views, matching the original Dashboard's composition.
 * @param {WindowContext} ctx
 * @param {{openTask: (scope: Endpoint, taskID: string) => void, openTrajectory: (scope: Endpoint, taskID: string) => void, openReview: (scope: Endpoint, request: any) => void}} options
 */
function registerDashboard(ctx, options) {
  const { Windows, Layout, Server, Servers, Sessions, Tabs, Store, Toast, Theme } = ctx.services
  const changed = ctx.CreateSignal()
  const saved = Store.Value(
    "dashboard-view",
    /** @type {Saved} */ ({ server: "", scope: {}, views: {} }),
  )
  let server = ""
  let project = ""
  /** @type {Endpoint | undefined} */
  let endpoint
  /** @type {OperatorScope | undefined} */
  let registry
  /** @type {OperatorScope | undefined} */
  let scope
  let opened = false
  let loading = false
  let error = ""
  let revision = 0
  /** @type {Set<string>} */
  const retired = new Set()
  const keyOf = (/** @type {Endpoint} */ value) => JSON.stringify([value.server, value.directory])
  const visible = () => opened
  const canClose = (/** @type {any} */ request) => !retired.has(keyOf(request.scope))
  const owners = createRadarStreamManager(ctx, { visible, canClose })
  /** @returns {OperatorTarget} */
  const operatorTarget = () => (project ? { kind: "project", key: project } : { kind: "all" })
  const viewKey = () => JSON.stringify([server, registry?.coverage.datastore.id ?? "", project])
  const tab = () => (saved.Get().views[viewKey()]?.tab === "models" ? "models" : "tasks")
  const ratio = () => Math.min(0.75, Math.max(0.25, saved.Get().views[viewKey()]?.split ?? 0.55))
  /** @param {Preferences} patch */
  function saveView(patch) {
    const previous = saved.Get()
    const key = viewKey()
    saved.Set({
      ...previous,
      views: { ...previous.views, [key]: { ...previous.views[key], ...patch } },
    })
    changed.Fire()
  }
  const saveScope = () => {
    const previous = saved.Get()
    saved.Set({ ...previous, server, scope: { ...previous.scope, [server]: project } })
  }

  /** @param {string} id @param {string} [directory] */
  function openSession(id, directory) {
    const current = endpoint
    if (!current || !id) return
    const existing = Sessions.Get(id, current.server)
    const owner = existing?.directory ?? directory
    if (
      !owner ||
      (!scope?.directories.includes(owner) &&
        !(directory && scope?.directories.includes(directory) && existing))
    ) {
      Toast.Error("Session is unavailable in this Dashboard scope")
      return
    }
    if (!Tabs.Open({ server: current.server, sessionId: id, directory: owner })) {
      Toast.Error("Could not open session.")
      return
    }
    close()
  }

  /** Open the exact task owner in the main OpenCode window. The global overview does not create sessions.
   * @param {string} id @param {(owner: Endpoint, row: any) => void} action
   */
  async function withTaskOwner(id, action) {
    const current = endpoint
    const at = revision
    if (!current || !id) return
    try {
      const query = {
        scope: current,
        source: "tasks.detail",
        filter: { task: id },
        operatorTarget: operatorTarget(),
        order: "task",
        window: 1,
      }
      const [row] = await owners.read(query)
      owners.close(query)
      if (at !== revision || !opened || endpoint !== current) return
      const directory = row?.project_directory
      if (typeof directory !== "string" || !scope?.directories.includes(directory))
        throw new Error("That task is outside the selected projects.")
      if (
        !registry?.coverage.projects.some((entry) =>
          entry.checkouts.some((checkout) => checkout.directory === directory && checkout.loaded),
        )
      )
        throw new Error("Open a session in the destination checkout first.")
      const known = Sessions.List({ server: current.server, directory })
      const session = known.find((item) => item.id === row.session_id) ?? known[0]
      let sessionID = session?.id
      if (!sessionID && row.session_id) {
        const found = await Server.RequestAsync(
          "GET",
          "/api/session/" + Server.EncodeUri(row.session_id),
          undefined,
          { server: current.server, timeout: 8 },
        )
        if (found.ok && found.json?.location?.directory === directory) sessionID = row.session_id
      }
      if (at !== revision || !opened || endpoint !== current) return
      if (!sessionID) throw new Error("Open a session in the destination checkout first.")
      if (!Tabs.Open({ server: current.server, sessionId: sessionID, directory }))
        throw new Error("Could not open the task's session.")
      const owner = { id: sessionID, server: current.server, directory }
      action(owner, row)
      close()
    } catch (cause) {
      if (at === revision && opened)
        Toast.Error("Could not open task", cause instanceof Error ? cause.message : String(cause))
    }
  }
  const openTask = (/** @type {string} */ id) =>
    void withTaskOwner(id, (owner) => options.openTask(owner, id))
  const openTrajectory = (/** @type {string} */ id) =>
    void withTaskOwner(id, (owner) => options.openTrajectory(owner, id))
  const openReview = (/** @type {any} */ value) => {
    const id = value?.taskID ?? value?.task_id ?? value
    if (typeof id !== "string") return
    void withTaskOwner(id, (owner, row) =>
      options.openReview(owner, {
        taskID: id,
        projectDirectory: owner.directory,
        reference: row.reference,
        request: value?.request ?? { mode: "task" },
      }),
    )
  }
  const radar = createDashboardRadar(ctx, {
    visible,
    canClose,
    onOpenTask: (/** @type {string} */ id) => selectTask(id),
    onOpenTasks: () => selectTab("tasks"),
    onOpenSession: openSession,
    onOpenTrajectory: openTrajectory,
    onOpenReview: openReview,
  })
  const tasks = createDashboardTasks(ctx, {
    visible: () => opened && tab() === "tasks",
    canClose,
    openTask,
    openTrajectory,
    openReview,
    openSession,
    selectRadar: (/** @type {string} */ id) => radar.select?.(id),
  })
  const agents = createDashboardModels(ctx, {
    visible: () => opened && tab() === "models",
    canClose,
    openTrajectory,
  })

  function closeChildren() {
    owners.closeAll()
    radar.close()
    tasks.close()
    agents.close()
  }
  function close() {
    opened = false
    revision++
    closeChildren()
    endpoint = undefined
    registry = undefined
    scope = undefined
    loading = false
    error = ""
    changed.Fire()
  }
  function companion() {
    if (!endpoint || !registry || !scope) return
    if (tab() === "models") {
      tasks.close()
      agents.open(endpoint, operatorTarget(), registry)
    } else {
      agents.close()
      tasks.open(endpoint, operatorTarget(), registry)
    }
  }
  /** @param {"tasks"|"models"} next */
  function selectTab(next) {
    if (tab() === next) return
    saveView({ tab: next })
    companion()
    changed.Fire()
  }
  /** @param {string} id */
  function selectTask(id) {
    selectTab("tasks")
    tasks.select(id)
  }
  /** @param {Endpoint} current @param {OperatorTarget} target */
  async function readScope(current, target) {
    const result = await Server.RpcAsync(
      "lazers.streams",
      "operatorScope",
      { target },
      { server: current.server, directory: current.directory, timeout: 12 },
    )
    if (!result.ok || !result.json?.output?.coverage)
      throw new Error(result.error || "LAZERS project registry is unavailable.")
    return /** @type {OperatorScope} */ (result.json.output)
  }
  async function discover() {
    const at = ++revision
    closeChildren()
    endpoint = undefined
    registry = undefined
    scope = undefined
    loading = true
    error = ""
    changed.Fire()
    const current = server
    try {
      if (Servers.List().find((entry) => entry.key === current)?.state !== "ready")
        throw new Error("No connected server.")
      const result = await Server.RequestAsync("GET", "/api/debug/location", undefined, {
        server: current,
        timeout: 6,
      })
      if (!result.ok || !Array.isArray(result.json))
        throw new Error(result.error || "Could not discover loaded OpenCode locations.")
      for (const location of result.json) {
        if (!opened || at !== revision) return
        if (typeof location.directory !== "string") continue
        const candidate = { id: "", server: current, directory: location.directory }
        if (retired.has(keyOf(candidate))) continue
        try {
          const all = await readScope(candidate, { kind: "all" })
          if (!opened || at !== revision) return
          endpoint = candidate
          registry = all
          if (project && !all.coverage.projects.some((entry) => entry.key === project)) {
            project = ""
            saveScope()
          }
          const chosen = project ? await readScope(candidate, operatorTarget()) : all
          if (!opened || at !== revision) return
          scope = chosen
          radar.open(candidate, operatorTarget())
          companion()
          return
        } catch (cause) {
          if (at !== revision || !opened) return
          endpoint = undefined
          registry = undefined
          scope = undefined
          error = cause instanceof Error ? cause.message : String(cause)
        }
      }
      throw new Error(
        "No loaded LAZERS endpoint is available on this server." + (error ? " " + error : ""),
      )
    } catch (cause) {
      if (at === revision && opened) error = cause instanceof Error ? cause.message : String(cause)
    } finally {
      if (at === revision && opened) {
        loading = false
        changed.Fire()
      }
    }
  }
  /** @param {string} id */
  function selectServer(id) {
    if (!id || id === server) return
    server = id
    project = saved.Get().scope[id] ?? ""
    retired.clear()
    saveScope()
    void discover()
  }
  /** @param {string} id */
  async function selectProject(id) {
    if (id === project || !endpoint || !registry) return
    project = id
    saveScope()
    const at = ++revision
    closeChildren()
    scope = undefined
    loading = true
    error = ""
    changed.Fire()
    const current = endpoint
    try {
      const chosen = project ? await readScope(current, operatorTarget()) : registry
      if (at !== revision || !opened) return
      scope = chosen
      radar.open(current, operatorTarget())
      companion()
    } catch (cause) {
      if (at === revision && opened) error = cause instanceof Error ? cause.message : String(cause)
    } finally {
      if (at === revision && opened) {
        loading = false
        changed.Fire()
      }
    }
  }
  function refresh() {
    retired.clear()
    void discover()
  }
  function open() {
    if (opened) return
    const servers = Servers.List()
    const prior = saved.Get().server
    server =
      servers.find((entry) => entry.key === prior)?.key ??
      servers.find((entry) => entry.key === "local")?.key ??
      servers[0]?.key ??
      "local"
    project = saved.Get().scope[server] ?? ""
    opened = true
    retired.clear()
    changed.Fire()
    task.defer(() => {
      if (opened) Layout.Focus("dashboard-close")
    })
    void discover()
  }
  Servers.Changed.Connect(() => {
    if (!opened) return
    const state = Servers.List().find((entry) => entry.key === server)?.state
    if (state !== "ready" && endpoint) {
      retired.add(keyOf(endpoint))
      void discover()
    } else if (state === "ready" && !endpoint && !loading) void discover()
    else changed.Fire()
  })
  Server.OnEvent("location.shutdown", { allServers: true }).Connect((event) => {
    if (!opened || !endpoint || event.serverId !== endpoint.server) return
    const location = event.data?.location
    if (
      location?.workspaceID !== undefined ||
      (location?.directory ?? event.directory) !== endpoint.directory
    )
      return
    retired.add(keyOf(endpoint))
    void discover()
  })
  Theme.Changed.Connect(() => changed.Fire())
  saved.Changed.Connect(() => changed.Fire())

  /** @param {View} view @param {{width: number,height: number}} props */
  function render(view, props) {
    const projects = registry?.coverage.projects ?? []
    const available = (scope?.coverage.projects ?? []).filter((item) => item.loaded).length
    const total = scope?.coverage.projects.length ?? 0
    const header = view.Memo("dashboard-toolbar", changed.Version() + ":" + props.width, () =>
      ui.row(
        {
          key: "dashboard-toolbar",
          w: "full",
          minW: 0,
          pl: 16,
          pr: 92,
          py: 10,
          align: "center",
          gap: 10,
          wrap: true,
        },
        [
          ui.icon("eye", { size: 16, color: "icon-base" }),
          ui.text("Dashboard", { size: 14, weight: "semibold", color: "text-strong" }),
          ui.box({ w: 1, h: 20, fill: "border-base" }),
          ui.frame(
            {
              direction: "row",
              gap: 8,
              align: "center",
              keys: ["shift+Tab"],
              onKey: () => Layout.Focus("dashboard-close"),
            },
            [
              ui.text("Server", { size: 12, color: "text-weak" }),
              ui.select({
                key: "dashboard-server",
                label: "Dashboard server",
                value: server,
                options: Servers.List().map((entry) => ({
                  value: entry.key,
                  label: entry.name || entry.key,
                })),
                w: 155,
                onChange: (event) => event.value && selectServer(event.value),
              }),
            ],
          ),
          ui.row({ gap: 8, align: "center" }, [
            ui.text("Scope", { size: 12, color: "text-weak" }),
            ui.select({
              key: "dashboard-project",
              label: "Dashboard scope",
              value: project,
              options: [
                { value: "", label: "All projects" },
                ...projects.map((item) => ({ value: item.key, label: item.name })),
              ],
              w: 155,
              disabled: !registry,
              onChange: (event) =>
                typeof event.value === "string" && void selectProject(event.value),
            }),
          ]),
          ui.iconButton({
            key: "dashboard-refresh",
            icon: "refresh",
            label: "Refresh scope",
            onPress: refresh,
            disabled: loading,
          }),
          ui.box({ grow: 1, minW: 0 }),
          scope
            ? ui.row({ gap: 6, align: "center" }, [
                ui.box({ w: 6, h: 6, radius: 3, fill: available ? "status-success" : "text-weak" }),
                ui.text(`${available} of ${total} projects loaded`, {
                  size: 12,
                  color: "text-weak",
                  noWrap: true,
                }),
              ])
            : null,
        ],
      ),
    )
    if (!scope)
      return ui.col({ key: "dashboard", w: "full", h: "full", fill: "bg-base" }, [
        header,
        ui.divider(),
        ui.col({ w: "full", grow: 1, center: true, gap: 10, pad: 20 }, [
          loading ? ui.loader({}) : ui.icon("eye", { size: 24, color: "icon-weak" }),
          ui.text(loading ? "Finding a loaded LAZERS endpoint…" : error || "No connected server.", {
            size: 13,
            color: "text-weak",
            wrap: true,
            textAlign: "center",
          }),
          !loading
            ? ui.button({ text: "Refresh scope", variant: "outline", onPress: refresh })
            : null,
        ]),
      ])
    const narrow = props.width < 850
    const availableHeight = Math.max(160, props.height - 58)
    const first = narrow
      ? Math.round(availableHeight * ratio())
      : Math.round((props.width - 6) * ratio())
    const primaryWidth = narrow ? props.width : first
    const primaryHeight = narrow ? first : availableHeight
    const companionWidth = narrow ? props.width : props.width - first - 6
    const companionHeight = Math.max(
      100,
      (narrow ? availableHeight - first - 6 : availableHeight) - 38,
    )
    const primary = radar.render(view, { width: primaryWidth, height: primaryHeight })
    const secondary = ui.col(
      { key: "dashboard-companion", w: "full", h: "full", minH: 0, minW: 0 },
      [
        ui.tabs({
          key: "dashboard-tabs",
          label: "Dashboard companion",
          w: "full",
          px: 12,
          value: tab(),
          variant: "underline",
          items: [
            { id: "tasks", label: "Tasks" },
            { id: "models", label: "Agents" },
          ],
          onChange: (event) => {
            if (event.value === "tasks" || event.value === "models") selectTab(event.value)
          },
        }),
        tab() === "tasks"
          ? tasks.render(view, { width: companionWidth, height: companionHeight })
          : ui.box({ w: "full", grow: 1, minH: 0, minW: 0, clip: true }, [
              agents.render(view, { width: companionWidth, height: companionHeight }),
            ]),
      ],
    )
    return ui.col({ key: "dashboard", w: "full", h: "full", minW: 0, minH: 0, fill: "bg-base" }, [
      header,
      ui.divider(),
      ui.splitPane(
        {
          key: "dashboard-split",
          label: "Resize dashboard panes",
          dir: narrow ? "vertical" : "horizontal",
          w: "full",
          grow: 1,
          minH: 0,
          minW: 0,
          size: first,
          minSize: narrow ? 160 : Math.round(props.width * 0.25),
          maxSize: narrow ? Math.max(160, availableHeight - 160) : Math.round(props.width * 0.75),
          onResize: (event) => {
            if (typeof event.size === "number")
              saveView({
                split: event.size / Math.max(1, narrow ? availableHeight : props.width - 6),
              })
          },
        },
        [primary, secondary],
      ),
    ])
  }
  // The host's dialog presets cannot set an inset. The window overlay gives the
  // Dashboard a centered card with identical clearance from each window edge.
  ctx.AddSlot({
    id: "dashboard-overlay",
    at: "window.overlay",
    render: (view, props) => {
      changed.Version()
      if (!opened) return null
      const bounds = Windows.ParentBounds()
      const narrow = Layout.Narrow()
      const inset = 48
      const width = props.width ?? bounds?.width ?? (narrow ? 680 : 1350)
      const height = props.height ?? bounds?.height ?? 900
      const pin = { left: inset, right: inset, top: inset, bottom: inset }
      return ui.box({ key: "dashboard-overlay", w: "full", h: "full" }, [
        ui.box({
          key: "dashboard-scrim",
          pin: { left: 0, right: 0, top: 0, bottom: 0 },
          fill: view.dark ? "#00000055" : "#00000033",
          focusable: false,
          onPress: close,
        }),
        ui.frame(
          {
            key: "dashboard-card",
            pin,
            direction: "col",
            role: "region",
            label: "LAZERS Dashboard",
            focusReturn: "plugin-titlebar-lazers.dashboard",
            keys: ["Escape"],
            onKey: close,
            radius: 12,
            border: "border-base",
            shadow: "overlay",
            clip: true,
            fill: "bg-base",
            onPress: () => {},
          },
          [
            render(view, {
              width: Math.max(0, width - 2 * inset - 2),
              height: Math.max(0, height - 2 * inset - 2),
            }),
            ui.frame(
              {
                pin: { top: 10, right: 16 },
                keys: ["Tab"],
                onKey: () => Layout.Focus("dashboard-server-trigger"),
              },
              [
                ui.button({
                  key: "dashboard-close",
                  text: "Close",
                  variant: "ghost",
                  label: "Close Dashboard",
                  onPress: close,
                }),
              ],
            ),
          ],
        ),
      ])
    },
  })
  ctx.AddTitlebarItem({
    id: "dashboard",
    show: () => {
      changed.Version()
      return { label: "", title: "Open LAZERS Dashboard", icon: "eye", pressed: opened }
    },
    run: open,
  })
  ctx.AddSlot({
    id: "dashboard-sidebar",
    at: "sidebar.section",
    order: 5,
    render: () =>
      ui.row(
        {
          key: "dashboard-sidebar-launcher",
          role: "button",
          focusable: true,
          label: "Open LAZERS Dashboard",
          w: "full",
          h: 30,
          px: 10,
          gap: 8,
          radius: 5,
          cursor: "pointer",
          hover: "surface-hover",
          align: "center",
          onPress: open,
        },
        [
          ui.icon("eye", { size: 16, color: "icon-base" }),
          ui.text("Dashboard", { size: 13, noWrap: true, color: "text-base" }),
        ],
      ),
  })
  ctx.AddCommand({ id: "dashboard", title: "Open LAZERS Dashboard", run: open })
}

module.exports = { registerDashboard }
