// @ts-check
/* global task */

const ui = require("@opencode/ui")
const { createRadarStreamManager } = require("./radar-streams")
const { renderTasksList } = require("./tasks-list")
const { renderTaskDetail } = require("./task-detail")
const controls = require("./tasks-controls")

/** @typedef {{server: string, directory: string, id?: string}} DashboardScope */
/** @typedef {{kind: "all"} | {kind: "project", key: string}} OperatorTarget */

/**
 * Dashboard's task companion. Its list is an operator-scoped tasks.schedule stream. Detail RPCs
 * use the owner session and project directory from the selected row, so no routed session is
 * required to browse or inspect work across projects.
 * @param {WindowContext} ctx
 * @param {{visible?: () => boolean, canClose?: (request: any) => boolean, openTask?: (taskID: string) => void, openTrajectory?: (taskID: string) => void, openReview?: (row: any) => void, openSession?: (sessionID: string, directory?: string) => void, selectRadar?: (taskID: string) => void}} options
 */
function createDashboardTasks(ctx, options = {}) {
  const { I18n, Menu, Server, Sessions, Theme } = ctx.services
  const changed = ctx.CreateSignal()
  const search = ctx.CreateEditor()
  let active = false
  /** @type {DashboardScope | undefined} */
  let scope
  /** @type {import("../../src/projects/operator-contract").OperatorScope | undefined} */
  let registry
  let pending = false
  let inspectorRatio = 0.44
  /** @type {OperatorTarget | undefined} */
  let operatorTarget
  /** @type {any[]} */
  let sourceRows = []
  /** @type {any[]} */
  let items = []
  /** @type {any} */
  let detail
  let selectedID = ""
  /** @type {string | null} */
  let next = null
  /** @type {number | undefined} */
  let count
  let error = ""
  let detailError = ""
  let loading = false
  let request = 0
  let searchOpen = false
  let selectedStates = ["open"]
  let selectedStateLabel = "Open"
  let inspectorOpen = true
  const expandedSections = new Set()
  /** @type {any[]} */
  let detailRows = []
  let selectionRequest = 0
  let detailRevision = 0
  /** @type {any} */
  let detailLease
  /** @type {any} */
  let pageLease
  const streams = createRadarStreamManager(ctx, {
    visible: () => active && (options.visible ? options.visible() : true),
    canClose: options.canClose,
  })
  const notify = () => changed.Fire()
  /** @param {any} row */
  const owner = (row) =>
    scope && row?.project_directory
      ? {
          server: scope.server,
          directory: String(row.project_directory),
          ...(row.session_id ? { id: String(row.session_id) } : {}),
        }
      : undefined
  /** @param {any} row */
  const item = (row) => ({
    taskID: String(row.task_id),
    reference: row.reference ? String(row.reference) : undefined,
    title: String(row.title || row.objective || "Untitled task"),
    objective: String(row.objective || row.title || ""),
    status: row.status ? String(row.status) : undefined,
    reason: row.reason ? String(row.reason) : null,
  })
  /** @param {string} taskID */
  const cachedTask = (taskID) =>
    detailRows.find((row) => String(row.task_id) === String(taskID)) ||
    sourceRows.find((row) => String(row.task_id) === String(taskID))

  async function read(more = false) {
    const current = scope
    const target = operatorTarget
    if (!current || !target || (more && !next)) return
    const version = ++request
    loading = true
    error = ""
    notify()
    const input = {
      scope: current,
      source: "tasks.schedule",
      filter: { states: selectedStates, search: search.Text().trim().slice(0, 200) },
      operatorTarget: target,
      order: "schedule",
      window: more ? 25 : 50,
      ...(more ? { anchor: { key: [next], place: "start" } } : {}),
    }
    if (pageLease && JSON.stringify(pageLease) !== JSON.stringify(input)) streams.close(pageLease)
    pageLease = input
    const priorRows = more ? sourceRows : []
    const mergeRows = (/** @type {any[]} */ rows) => {
      sourceRows = [...new Map([...priorRows, ...rows].map((row) => [row.task_id, row])).values()]
      items = sourceRows.map(item)
    }
    const updatePage = (/** @type {any[]} */ rows) => {
      const info = streams.info(input)
      const hasMore = info?.after === "more" || (typeof info?.after === "number" && info.after > 0)
      next = hasMore ? String(rows.at(-1)?.task_id || "") : null
      count = next ? undefined : items.length
    }
    try {
      const rows = await streams.read(input, (changedRows) => {
        if (version !== request) return
        mergeRows(changedRows)
        updatePage(changedRows)
        notify()
      })
      if (version !== request || !active) return
      mergeRows(rows)
      updatePage(rows)
      if (!selectedID && items[0]) await select(items[0].taskID)
    } catch (cause) {
      if (version === request) error = cause instanceof Error ? cause.message : String(cause)
    } finally {
      if (version === request) {
        loading = false
        notify()
      }
    }
  }

  /** @param {string} taskID */
  async function select(taskID) {
    const current = scope
    if (!current || !operatorTarget) return
    const selection = ++selectionRequest
    if (detailLease) streams.close(detailLease)
    const input = {
      scope: current,
      source: "tasks.detail",
      filter: { task: taskID },
      operatorTarget,
      order: "task",
      window: 1,
    }
    detailLease = input
    selectedID = taskID
    detail = undefined
    detailError = ""
    notify()
    const update = (/** @type {any[]} */ rows) => {
      if (selection !== selectionRequest || !active) return
      detailRows = rows
      const failure = streams.info(input)?.error
      if (failure) {
        detailError = failure.message
        notify()
        return
      }
      return applyDetail(rows[0], taskID, selection)
    }
    try {
      const rows = await streams.read(input, update)
      await update(rows)
    } catch (cause) {
      if (selection === selectionRequest) {
        detailError = cause instanceof Error ? cause.message : String(cause)
        notify()
      }
    }
  }

  /** @param {any} row @param {string} taskID @param {number} selection */
  async function applyDetail(row, taskID, selection) {
    const revision = ++detailRevision
    detailError = ""
    const target = owner(row)
    if (selection !== selectionRequest) return
    if (!row?.body || !target) {
      detailError = "The task is unavailable in this Dashboard scope."
      notify()
      return
    }
    if (!items.some((entry) => entry.taskID === taskID)) {
      items = [item({ ...row, title: row.body.proposal?.objective }), ...items]
    }
    const checkout = registry?.coverage.projects
      .flatMap((entry) => entry.checkouts)
      .find((entry) => entry.directory === target.directory)
    detail = {
      status: "found",
      task: row.body,
      reference: row.reference,
      classification: row.classification,
      classificationHistory: row.classification_history ?? [],
      advice: row.advice,
      auditHistory: row.audit_history,
      disposition: row.disposition,
      execution: row.execution,
      recordedState: row.node_state,
      architectSessionID: row.architect_session_id,
    }
    const sessions = checkout?.loaded
      ? Sessions.List({ server: target.server, directory: target.directory })
      : []
    const session =
      sessions.find((entry) => entry.id === target.id || entry.id === row.architect_session_id) ??
      sessions[0]
    if (!session) {
      notify()
      return
    }
    try {
      const result = await Server.RpcAsync(
        "lazers.tasks",
        "nativeDetail",
        { sessionID: session.id, taskID },
        { server: target.server, directory: target.directory, timeout: 12 },
      )
      if (selection !== selectionRequest || revision !== detailRevision) return
      if (!result.ok || !result.json || !("output" in result.json))
        throw new Error(result.error || "Could not load task details.")
      if (active && result.json.output?.status === "found") detail = result.json.output
    } catch (cause) {
      if (active && selection === selectionRequest && revision === detailRevision)
        detailError = cause instanceof Error ? cause.message : String(cause)
    }
    notify()
  }

  async function chooseStates() {
    const picked = await Menu.OpenAsync({
      anchorKey: "dashboard-task-state",
      label: "Dashboard task status",
      items: controls.groups.flatMap((group, index) => [
        ...(index ? [/** @type {const} */ ({ kind: "separator" })] : []),
        ...group.map((value) => ({
          id: value,
          title: controls.states.find((entry) => entry.value === value)?.label || value,
          checked: value === "all" ? selectedStates.length === 0 : selectedStates.includes(value),
        })),
      ]),
    })
    if (!picked) return
    selectedStates =
      picked === "all"
        ? []
        : selectedStates.includes(picked)
          ? selectedStates.filter((value) => value !== picked)
          : [...selectedStates, picked]
    selectedStateLabel = selectedStates.length
      ? controls.states
          .filter((entry) => selectedStates.includes(entry.value))
          .map((entry) => entry.label)
          .join(" · ")
      : "All"
    selectionRequest++
    streams.closeAll()
    items = []
    sourceRows = []
    detailRows = []
    selectedID = ""
    detail = undefined
    void read()
  }

  search.Changed.Connect(() => {
    streams.closeAll()
    items = []
    sourceRows = []
    detailRows = []
    selectedID = ""
    detail = undefined
    const at = ++request
    selectionRequest++
    task.delay(0.12, () => {
      if (at === request && active) void read()
    })
  })

  const detailActions = {
    /** @param {number} at */
    clock: (at) => I18n.Date(at, "time"),
    /** @param {number} at */
    eventDate: (at) => I18n.Date(at, "monthDayTime"),
    toggleInspector: () => {
      inspectorOpen = !inspectorOpen
      notify()
    },
    /** @param {string} section */
    toggleSection: (section) => {
      if (expandedSections.has(section)) expandedSections.delete(section)
      else expandedSections.add(section)
      notify()
    },
    /** @param {string} id */
    openRelatedTask: (id) => void select(id),
    /** @param {string} id */
    openSession: (id) => options.openSession?.(id, owner(cachedTask(selectedID))?.directory),
    openTrajectory: () => options.openTrajectory?.(selectedID),
    openReview: () => options.openReview?.(cachedTask(selectedID)),
    moreActions: async () => {
      const row = cachedTask(selectedID)
      /** @type {any[]} */
      const entries = [
        options.openTask ? { id: "task", title: "Open task" } : null,
        options.selectRadar ? { id: "radar", title: "Open in Radar" } : null,
        options.openTrajectory ? { id: "trajectory", title: "Open in Trajectory" } : null,
        options.openReview ? { id: "review", title: "Open Changes" } : null,
      ].filter(Boolean)
      const picked = await Menu.OpenAsync({
        anchorKey: "task-more-actions",
        label: "More task actions",
        items: entries,
      })
      if (picked === "task") options.openTask?.(selectedID)
      if (picked === "radar") options.selectRadar?.(selectedID)
      if (picked === "trajectory") options.openTrajectory?.(selectedID)
      if (picked === "review" && row) options.openReview?.(row)
    },
    /** @param {string} url */
    openPullRequest: (url) => {
      if (/^https?:\/\//.test(url)) ctx.services.System.OpenExternal(url)
    },
    async start() {
      const current = scope
      const id = selectedID
      const row = cachedTask(id)
      const project = registry?.coverage.projects.find((entry) =>
        entry.checkouts.some(
          (checkout) => checkout.directory === row?.project_directory && checkout.loaded,
        ),
      )
      if (!current || !row || !project || pending) return
      const directory = row.project_directory
      const request = {
        target: { kind: "project", key: project.key, directory },
        taskID: id,
        revision: 1,
      }
      pending = true
      detailError = ""
      notify()
      try {
        const invoke = (/** @type {any} */ input) =>
          Server.RpcAsync("lazers.tasks", "startOperator", input, {
            server: current.server,
            directory,
            timeout: 30,
          })
        let reply = await invoke(request)
        if (scope !== current || !active) return
        if (!reply.ok) throw new Error(reply.error || "Could not start task")
        if (reply.json?.output?.status === "source_required") {
          const choice = reply.json.output
          const picked = await Menu.OpenAsync({
            anchorKey: "start-task",
            label: choice.reason || "Choose the starting checkout",
            items: choice.choices.map((/** @type {any} */ source, /** @type {number} */ index) => ({
              id: String(index),
              title: source.branch || source.directory,
              description: source.directory,
            })),
          })
          if (scope !== current || !active || typeof picked !== "string") return
          const source = choice.choices[Number(picked)]
          if (!source) return
          reply = await invoke({ ...request, source })
        }
        if (
          !reply.ok ||
          reply.json?.output?.status === "source_required" ||
          reply.json?.output?.status === "refused"
        )
          throw new Error(
            reply.error ||
              reply.json?.output?.reason ||
              reply.json?.output?.guidance ||
              "Could not start task",
          )
        if (scope === current && selectedID === id) {
          await read()
          await select(id)
        }
      } catch (cause) {
        if (scope === current && selectedID === id)
          detailError = cause instanceof Error ? cause.message : String(cause)
      } finally {
        if (scope === current) {
          pending = false
          notify()
        }
      }
    },
  }

  return {
    /** @param {DashboardScope} nextScope @param {OperatorTarget} nextTarget @param {import("../../src/projects/operator-contract").OperatorScope} [nextRegistry] */
    open(nextScope, nextTarget, nextRegistry) {
      active = true
      scope = nextScope
      registry = nextRegistry
      operatorTarget = nextTarget
      streams.closeAll()
      sourceRows = []
      detailRows = []
      items = []
      selectedID = ""
      detail = undefined
      error = ""
      void read()
      notify()
    },
    close() {
      active = false
      request++
      selectionRequest++
      streams.closeAll()
      scope = undefined
      registry = undefined
      pending = false
      operatorTarget = undefined
      sourceRows = []
      detailRows = []
      items = []
      detail = undefined
      selectedID = ""
      notify()
    },
    select,
    /** @param {any} view @param {{width: number, height: number}} props */
    render(view, props) {
      return /** @type {any} */ (view).Memo(
        "dashboard-tasks",
        String(changed.Version()) + ":" + props.width + ":" + props.height,
        () => {
          const list = renderTasksList(
            ui,
            { items, selectedID, loading, error, next },
            { select, more: () => void read(true), refresh: () => void read() },
          )
          const inspector = renderTaskDetail(
            {
              detail,
              loading: Boolean(selectedID) && loading,
              error: detailError,
              pending,
              open: inspectorOpen,
              expandedSections,
              width: props.width,
              activityInk: /** @type {import("@opencode/ui").Color} */ (
                Theme.Resolve("text-interactive")
              ),
            },
            detailActions,
          )
          return ui.col(
            { key: "dashboard-tasks", w: "full", grow: 1, minW: 0, minH: 0, fill: "bg-base" },
            [
              ui.row(
                {
                  key: "dashboard-task-toolbar",
                  w: "full",
                  px: 12,
                  py: 8,
                  gap: 6,
                  align: "center",
                },
                [
                  ui.text("Tasks", { size: 13, weight: "semibold" }),
                  count === undefined
                    ? null
                    : ui.text(String(count), { size: 11, color: "text-weak" }),
                  ui.col({ grow: 1, minW: 0 }),
                  ui.button({
                    key: "dashboard-task-state",
                    text: selectedStateLabel,
                    variant: "ghost",
                    onPress: () => void chooseStates(),
                  }),
                  ui.iconButton({
                    key: "dashboard-task-search",
                    icon: "magnifying-glass",
                    label: searchOpen ? "Close search" : "Search tasks",
                    help: searchOpen ? "Close search" : "Search tasks",
                    variant: "ghost",
                    size: "small",
                    pressed: searchOpen,
                    onPress: () => {
                      searchOpen = !searchOpen
                      if (searchOpen) task.defer(() => search.Focus())
                      else search.SetText("")
                      notify()
                    },
                  }),
                ],
              ),
              searchOpen
                ? ui.field({
                    key: "dashboard-task-search-field",
                    label: "Find tasks",
                    editor: search,
                    placeholder: controls.search,
                    clearable: true,
                  })
                : null,
              ui.splitPane(
                {
                  key: "dashboard-task-split",
                  dir: "vertical",
                  w: "full",
                  grow: 1,
                  minH: 0,
                  size: inspectorOpen
                    ? Math.max(110, Math.round(props.height * inspectorRatio))
                    : Math.max(110, props.height - 74),
                  minSize: 110,
                  maxSize: Math.max(140, props.height - 110),
                  onResize: (event) => {
                    if (typeof event.size === "number") {
                      inspectorRatio = event.size / Math.max(1, props.height)
                      notify()
                    }
                  },
                },
                [list, inspector],
              ),
            ],
          )
        },
      )
    },
  }
}

module.exports = { createDashboardTasks }
