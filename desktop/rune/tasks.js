// @ts-check
/* global task */

const ui = require("@opencode/ui")
const renderTasksList = require("./tasks-list")
const { renderTaskDetail } = require("./task-detail")

/** @param {WindowContext} ctx */
function registerTasks(ctx) {
  const { Layout, Server, Sessions, System, Tabs } = ctx.services
  const changed = ctx.CreateSignal()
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
  let includeCompleted = false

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
    if (id) detailError = ""
    else listError = ""
    changed.Fire()
    try {
      if (id) {
        const result = await rpc(scope, "nativeDetail", { sessionID: scope.id, taskID: id })
        if (version === request && !task.signal.aborted) detail = result
      } else {
        const result = await rpc(scope, "nativeList", {
          sessionID: scope.id,
          limit: 25,
          includeCompleted,
          ...(more ? { after: next } : {}),
        })
        if (version !== request || task.signal.aborted) return
        projectDirectory = result.projectDirectory
        items = more ? items.concat(result.items) : result.items
        next = result.next
      }
    } catch (error) {
      if (version !== request || task.signal.aborted) return
      if (id) detailError = String(error instanceof Error ? error.message : error)
      else listError = String(error instanceof Error ? error.message : error)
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
    toggleCompleted() {
      includeCompleted = !includeCompleted
      items = []
      next = undefined
      return read()
    },
    refresh: () => !loading && read(),
  }
  const detailActions = {
    back() {
      selectedID = undefined
      detail = undefined
      return read()
    },
    refresh: () => !loading && read(),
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
      return view.Memo("lazers-tasks:" + props.sessionId, changed.Version(), () =>
        target?.id === props.sessionId && selectedID
          ? renderTaskDetail({ detail, loading, error: detailError, pending }, detailActions)
          : renderTasksList(
              ui,
              {
                items,
                selectedID,
                loading: !target || loading,
                error: listError,
                next,
                includeCompleted,
              },
              listActions,
            ),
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
