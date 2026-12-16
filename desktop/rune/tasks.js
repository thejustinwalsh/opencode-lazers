// @ts-check
/* global task */

const ui = require("@opencode/ui")
const controls = require("./tasks-controls")
const renderTasksList = require("./tasks-list")
const { renderTaskDetail } = require("./task-detail")

/** @param {WindowContext} ctx */
function registerTasks(ctx) {
  const { Layout, Server, Sessions, System, Tabs } = ctx.services
  const changed = ctx.CreateSignal()
  const search = ctx.CreateEditor()
  let scopeMode = "session"
  let stateFilter = "open"
  let inspectorOpen = false
  let inspectorRatio = 0.55
  const expandedSections = new Set()
  let searchOpen = false
  /** @type {number | undefined} */
  let count
  /** @type {{ id: string, server: string, directory: string } | undefined} */
  let target
  /** @type {string | undefined} */
  let selectedID
  /** @type {import("../../src/tasks/contract").TaskSummary[]} */
  let items = []
  /** @type {string | null | undefined} */
  let next
  /** @type {import("../../src/tasks/contract").TaskDetail | undefined} */
  let detail
  let listError = ""
  let detailError = ""
  let pending = false
  let loading = false
  let request = 0
  let invalidated = false
  let queued = false
  let projectDirectory = ""

  /** @param {NonNullable<typeof target>} scope @param {string} method @param {object} input */
  async function rpc(scope, method, input) {
    const result = await Server.RpcAsync("lazers.tasks", method, input, {
      server: scope.server,
      directory: scope.directory,
      timeout: method === "start" ? 30 : 12,
    })
    if (!result.ok || !result.json || !("output" in result.json))
      throw new Error(
        result.error || "OpenCode could not load the task result (" + result.status + ").",
      )
    return result.json.output
  }

  function invalidate() {
    invalidated = true
    if (queued || pending || loading || !target) return
    queued = true
    task.delay(0.12, () => {
      queued = false
      if (invalidated && !pending && !loading && target) return read()
    })
  }

  /** @param {boolean} [more] */
  async function read(more = false) {
    const scope = target
    if (!scope || (more && !next)) return
    const version = ++request
    const id = selectedID
    invalidated = false
    loading = true
    listError = ""
    if (!more) detailError = ""
    changed.Fire()
    try {
      const [listResult, detailResult] = await Promise.allSettled([
        rpc(scope, "nativeList", {
          sessionID: scope.id,
          limit: more ? 25 : Math.max(25, Math.min(items.length, 100)),
          state: stateFilter,
          scope: scopeMode,
          search: search.Text().trim().slice(0, 200),
          ...(more ? { after: next } : {}),
        }),
        id && !more ? rpc(scope, "nativeDetail", { sessionID: scope.id, taskID: id }) : undefined,
      ])
      if (version !== request || task.signal.aborted) return
      if (listResult.status === "fulfilled") {
        const result = listResult.value
        projectDirectory = result.projectDirectory
        items = more ? items.concat(result.items) : result.items
        next = result.next
        if (!more) count = result.count
      } else {
        listError = String(
          listResult.reason instanceof Error ? listResult.reason.message : listResult.reason,
        )
      }
      if (detailResult.status === "fulfilled") {
        if (id && !more) detail = detailResult.value
      } else {
        detailError = String(
          detailResult.reason instanceof Error ? detailResult.reason.message : detailResult.reason,
        )
      }
    } finally {
      if (version === request && !task.signal.aborted) {
        loading = false
        changed.Fire()
        if (invalidated) invalidate()
      }
    }
  }

  function clear() {
    request++
    target = undefined
    selectedID = undefined
    detail = undefined
    items = []
    count = undefined
    next = undefined
    listError = ""
    detailError = ""
    loading = false
    invalidated = false
    pending = false
    projectDirectory = ""
  }

  /** @param {PanelProps} props */
  function activate(props) {
    const session = Sessions.Routed()
    if (session?.id !== props.sessionId) return
    if (
      target?.id !== session.id ||
      target.server !== session.serverId ||
      target.directory !== session.directory
    ) {
      clear()
      target = { id: session.id, server: session.serverId, directory: session.directory }
    }
    invalidate()
  }

  const listActions = {
    /** @param {string} id */
    select(id) {
      selectedID = id
      detail = undefined
      return read()
    },
    more: () => !loading && read(true),
    refresh: () => !loading && read(),
  }
  const detailActions = {
    /** @param {string} section */
    toggleSection(section) {
      if (expandedSections.has(section)) expandedSections.delete(section)
      else expandedSections.add(section)
      changed.Fire()
    },
    toggleInspector() {
      inspectorOpen = !inspectorOpen
      changed.Fire()
    },
    /** @param {string} id @param {string} [directory] */
    openSession(id, directory) {
      if (target) Tabs.Open({ server: target.server, sessionId: id, directory })
    },
    /** @param {string} url */
    openPullRequest(url) {
      if (url.startsWith("https://") || url.startsWith("http://")) System.OpenExternal(url)
    },
    async start() {
      const scope = target
      const id = selectedID
      if (!scope || !id || pending) return
      pending = true
      detailError = ""
      changed.Fire()
      try {
        const result = await rpc(scope, "start", { revision: 1, sessionID: scope.id, taskID: id })
        if (scope !== target || task.signal.aborted) return
        if (result?.status === "refused")
          throw new Error(result.missing + " " + result.guidance + " Nothing was queued.")
        if (selectedID === id) await read()
      } catch (error) {
        if (scope === target && selectedID === id && !task.signal.aborted)
          detailError = String(error instanceof Error ? error.message : error)
      } finally {
        if (scope === target && !task.signal.aborted) {
          pending = false
          changed.Fire()
          if (invalidated) invalidate()
        }
      }
    },
  }

  Server.OnEvent("rpc.lazers.tasks.changed").Connect((event) => {
    if (event.type !== "rpc.lazers.tasks.changed" || event.serverId !== target?.server) return
    const directory = event.data?.projectDirectory ?? event.data?.data?.projectDirectory
    if (projectDirectory && directory && directory !== projectDirectory) return
    const panel = Layout.PanelState("tasks", target.id)
    if (panel !== "selected" && panel !== "visible") return
    invalidate()
  })
  Sessions.RoutedChanged.Connect((session) => {
    if (
      session?.id !== target?.id ||
      session?.serverId !== target?.server ||
      session?.directory !== target?.directory
    ) {
      clear()
      changed.Fire()
    }
  })
  search.Changed.Connect(() => invalidate())

  function toolbar() {
    return ui.col({ key: "tasks-toolbar", w: "full", gap: 5, px: 8, py: 5 }, [
      ui.row({ w: "full", minW: 0, align: "center", gap: 6, wrap: true }, [
        ui.text("Tasks", { size: 14, weight: "semibold" }),
        count === undefined ? null : ui.text(String(count), { size: 12, color: "text-weak" }),
        ui.col({ grow: 1, minW: 0 }),
        ui.select({
          key: "task-scope",
          label: "Task scope",
          value: scopeMode,
          options: controls.scopes,
          onChange: (event) => {
            if (event.value !== "project" && event.value !== "session") return
            scopeMode = event.value
            selectedID = undefined
            detail = undefined
            return read()
          },
        }),
        ui.select({
          key: "task-state-filter",
          label: "Task status",
          value: stateFilter,
          options: controls.states,
          onChange: (event) => {
            if (
              typeof event.value !== "string" ||
              !controls.states.some((option) => option.value === event.value)
            )
              return
            stateFilter = event.value
            return read()
          },
        }),
        ui.button({
          key: "task-search-toggle",
          text: searchOpen ? "Close search" : "Search",
          variant: "ghost",
          size: "small",
          onPress: () => {
            searchOpen = !searchOpen
            if (!searchOpen) search.SetText("")
            changed.Fire()
          },
        }),
      ]),
      searchOpen
        ? ui.field({
            key: "find-tasks",
            label: "Find tasks",
            icon: "magnifying-glass",
            w: "full",
            editor: search,
            placeholder: controls.search,
            clearable: true,
          })
        : null,
    ])
  }

  ctx.AddPanel({
    id: "tasks",
    title: "Tasks",
    description: "Review and dispatch LAZERS project work.",
    icon: "checklist",
    width: 460,
    mobile: { title: "Tasks", kind: "drawer", order: 10, icon: "checklist" },
    onFocus: activate,
    onClose: (props) => {
      if (target?.id === props.sessionId) clear()
    },
    render: (view, props) => {
      if (props.active && target?.id !== props.sessionId) task.defer(() => activate(props))
      return view.Memo(
        "lazers-tasks:" + props.sessionId,
        String(changed.Version()) + ":" + props.height,
        () => {
          const list = renderTasksList(
            ui,
            { items, selectedID, loading: !target || loading, error: listError, next },
            listActions,
          )
          const inspector = renderTaskDetail(
            {
              detail,
              loading: Boolean(selectedID) && loading,
              error: detailError,
              pending,
              open: inspectorOpen,
              expandedSections,
            },
            detailActions,
          )
          const contentHeight = Math.max(150, props.height - (searchOpen ? 90 : 46))
          return ui.col({ key: "tasks", w: "full", h: "full", minH: 0, minW: 0 }, [
            toolbar(),
            inspectorOpen
              ? ui.splitPane(
                  {
                    key: "tasks-split",
                    dir: "vertical",
                    w: "full",
                    grow: 1,
                    minH: 0,
                    size: contentHeight * inspectorRatio,
                    minSize: 70,
                    maxSize: Math.max(70, contentHeight - 100),
                    onResize: (event) => {
                      if (typeof event.size !== "number") return
                      inspectorRatio = event.size / contentHeight
                      changed.Fire()
                    },
                  },
                  [list, inspector],
                )
              : ui.col({ w: "full", grow: 1, minH: 0 }, [
                  ui.col({ w: "full", grow: 1, minH: 0 }, [list]),
                  inspector,
                ]),
          ])
        },
      )
    },
  })
  ctx.AddCommand({
    id: "tasks",
    title: "LAZERS: Tasks",
    run: () => Layout.OpenPanel("tasks"),
  })
}

module.exports = { registerTasks }
