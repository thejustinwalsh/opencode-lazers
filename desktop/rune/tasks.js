// @ts-check
/* global task */

const ui = require("@opencode/ui")
const controls = require("./tasks-controls")
const { renderTasksList } = require("./tasks-list")
const { renderTaskDetail, textControl } = require("./task-detail")
const { registerTaskTrajectory } = require("./task-trajectory")

/** Blend the same host hues as the Solid tool-call track. @param {string} interactive @param {string} critical */
function mixTrackInk(interactive, critical) {
  if (!/^#[0-9a-f]{8}$/i.test(interactive) || !/^#[0-9a-f]{8}$/i.test(critical))
    return "text-interactive"
  const color = [1, 3, 5]
    .map((offset) =>
      Math.round(
        Number.parseInt(interactive.slice(offset, offset + 2), 16) * 0.58 +
          Number.parseInt(critical.slice(offset, offset + 2), 16) * 0.42,
      )
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")
  return /** @type {import("@opencode/ui").Color} */ ("#" + color)
}

/** @param {string} projectID */
function encodeProjectID(projectID) {
  return Array.from(new TextEncoder().encode(projectID), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")
}

/** @param {string} reference @param {string} projectID */
function nativeTaskMarkdownLink(reference, projectID) {
  if (!reference || !projectID || /[\u0000-\u001f\u007f-\u009f]/.test(projectID)) return reference
  return "[" + reference + "](.lazers/tasks/" + encodeProjectID(projectID) + "/" + reference + ")"
}

/** @param {string} value */
function decodeProjectID(value) {
  if (!/^(?:[0-9a-f]{2})+$/i.test(value)) return undefined
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(value.match(/.{2}/g) || [], (byte) => Number.parseInt(byte, 16)),
    )
  } catch {
    return undefined
  }
}

/** @param {string} href */
function nativeTaskLinkTarget(href) {
  const match = /^\.lazers\/tasks\/([0-9a-f]{2,})\/([A-Za-z][A-Za-z0-9]*-\d+)(?:\?.*)?$/.exec(href)
  if (!match) return undefined
  const projectID = decodeProjectID(match[1])
  return projectID ? { projectID, reference: match[2] } : undefined
}

/** @typedef {{ id: string, server: string, directory: string }} TaskScope */
/** @typedef {{ projectDirectory?: string, taskID: string, reference?: string, request?: { mode?: string, planID?: string }, pinned?: boolean }} ReviewOpen */
/** @typedef {(scope: TaskScope, open: ReviewOpen) => void} ReviewOpener */
/** @typedef {(scope: TaskScope, taskID: string) => void} TaskRouteOpener */

/** @param {WindowContext} ctx @param {{openReview?: ReviewOpener, openRadar?: TaskRouteOpener}=} options */
function registerTasks(ctx, options = {}) {
  const { I18n, Layout, Menu, Server, Sessions, System, Tabs, Theme, Workspace } = ctx.services
  const changed = ctx.CreateSignal()
  const search = ctx.CreateEditor()
  let scopeMode = "session"
  /** @type {string[]} */
  let selectedStates = ["open"]
  let selectedStateLabel = "Open"
  /** @type {Record<string, number>} */
  let stateCounts = {}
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

  const openTrajectory = registerTaskTrajectory(ctx, rpc, {
    openTask: (/** @type {TaskScope} */ scope) =>
      Layout.OpenPanel("tasks", { sessionId: scope.id }),
    openReview: options.openReview,
    openRadar: options.openRadar,
  })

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
    // NativeTaskListOutput is bounded to 100 rows. Stop before asking the host for a
    // cursor that the panel cannot display; this also makes repeated key presses idempotent.
    if (!scope || (more && (!next || items.length >= 100))) return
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
          states: selectedStates,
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
        if (!more) {
          count = result.count
          stateCounts = result.stateCounts ?? {}
          selectedStateLabel = result.stateLabel ?? selectedStateLabel
        }
        if (!id && !more && items[0]) {
          const first = items[0].taskID
          selectedID = first
          try {
            const initialDetail = await rpc(scope, "nativeDetail", {
              sessionID: scope.id,
              taskID: first,
            })
            if (version === request && !task.signal.aborted) detail = initialDetail
          } catch (error) {
            if (version === request && !task.signal.aborted)
              detailError = error instanceof Error ? error.message : String(error)
          }
        }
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
    stateCounts = {}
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
    more: () => !loading && Boolean(next) && items.length < 100 && read(true),
    refresh: () => !loading && read(),
  }
  const detailActions = {
    /** @param {number} at */
    clock: (at) => I18n.Date(at, "time"),
    /** @param {number} at */
    eventDate: (at) => I18n.Date(at, "monthDayTime"),
    async moreActions() {
      const scope = target
      const item = detail
      if (!scope || item?.status !== "found") return
      const picked = await Menu.OpenAsync({
        anchorKey: "task-more-actions",
        label: "More task actions",
        items: [
          { id: "copy", title: "Copy task link" },
          ...(item.task.proposal.sourcePlan ? [{ id: "source", title: "Open source plan" }] : []),
          { id: "trajectory", title: "Open in Trajectory" },
          ...(item.attempts?.length && options.openReview
            ? [{ id: "review", title: "Open Changes" }]
            : []),
          ...(options.openRadar ? [{ id: "radar", title: "Open in Radar" }] : []),
          { id: "architect", title: "Open Architect session" },
          ...(item.execution?.handoff?.binding.sessionID
            ? [{ id: "worker", title: "Open worker session" }]
            : []),
        ],
      })
      if (scope !== target || item.task.id !== selectedID) return
      if (picked === "copy") {
        const projectID = item.task.provenance.projectID
        System.CopyText(
          projectID && item.reference
            ? nativeTaskMarkdownLink(item.reference, projectID)
            : item.reference,
        )
      }
      if (picked === "source" && item.task.proposal.sourcePlan) {
        const source = item.task.proposal.sourcePlan
        Workspace.OpenFile(scope.id, source.path, {
          ...(source.line ? { startLine: source.line, endLine: source.line } : {}),
        })
      }
      if (picked === "trajectory") return openTrajectory(scope, item)
      if (picked === "review" && options.openReview) {
        const review = item.integrationReviews?.at(-1)
        return options.openReview(scope, {
          projectDirectory: item.task.provenance.projectDirectory,
          taskID: item.task.id,
          reference: item.reference,
          request: review ? { mode: "plan", planID: review.identity.planID } : { mode: "attempt" },
          ...(review ? { pinned: true } : {}),
        })
      }
      if (picked === "radar" && options.openRadar) return options.openRadar(scope, item.task.id)
      const sessionId =
        picked === "architect"
          ? (item.architectSessionID ?? item.task.provenance.sessionID)
          : picked === "worker"
            ? item.execution?.handoff?.binding.sessionID
            : null
      if (sessionId) Tabs.Open({ server: scope.server, sessionId })
    },
    openTrajectory() {
      if (target && detail?.status === "found") return openTrajectory(target, detail)
    },
    openReview() {
      const scope = target
      const item = detail
      const openReview = options.openReview
      if (!scope || item?.status !== "found" || !openReview) return
      const review = item.integrationReviews?.at(-1)
      openReview(scope, {
        projectDirectory: item.task.provenance.projectDirectory,
        taskID: item.task.id,
        reference: item.reference,
        request: review ? { mode: "plan", planID: review.identity.planID } : { mode: "task" },
        ...(review ? { pinned: true } : {}),
      })
    },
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
    /** @param {string} id */
    openRelatedTask(id) {
      if (!target || !id || id === selectedID) return
      void listActions.select(id)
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
      // A hidden panel does not own the routed session. Leave its snapshot intact and let
      // onFocus/activate reconcile it when the user actually opens Tasks; otherwise a global
      // route change causes a needless clear + render for every hidden panel.
      if (target) {
        const panel = Layout.PanelState("tasks", target.id)
        if (panel !== "selected" && panel !== "visible") return
      }
      clear()
      changed.Fire()
    }
  })
  Theme.Changed.Connect(() => changed.Fire())
  search.Changed.Connect(() => invalidate())
  search.KeyPressed.Connect((key) => {
    if (key !== "Escape" || !searchOpen) return
    searchOpen = false
    search.SetText("")
    changed.Fire()
  })

  /** @param {number} width */
  function toolbar(width) {
    return ui.col(
      { key: "tasks-toolbar", w: "full", gap: 8, px: width >= 480 ? 20 : 16, pt: 12, pb: 8 },
      [
        ui.row({ w: "full", minW: 0, align: "center", gap: 6, wrap: true }, [
          ui.text("Tasks", { size: controls.metrics.heading, weight: "semibold" }),
          count === undefined ? null : ui.text(String(count), { size: 12, color: "text-weak" }),
          ui.col({ grow: 1, minW: 0 }),
          textControl({
            key: "task-scope",
            text: scopeMode === "session" ? "Session" : "Project",
            endIcon: "chevron-down",
            menuTrigger: true,
            size: controls.metrics.body,
            px: 6,
            onPress: async () => {
              const current = target
              const picked = await Menu.OpenAsync({
                anchorKey: "task-scope",
                label: "Task scope",
                align: "end",
                items: controls.scopes.map(({ value, label }) => ({
                  id: value,
                  title: label,
                  checked: value === scopeMode,
                })),
              })
              if (
                current !== target ||
                (picked !== "session" && picked !== "project") ||
                picked === scopeMode
              )
                return
              scopeMode = picked
              selectedID = undefined
              detail = undefined
              return read()
            },
          }),
          textControl({
            key: "task-state-filter",
            label: "Task status",
            text: selectedStateLabel,
            endIcon: "chevron-down",
            menuTrigger: true,
            size: controls.metrics.body,
            px: 6,
            onPress: async () => {
              const current = target
              const picked = await Menu.OpenAsync({
                anchorKey: "task-state-filter",
                label: "Task status",
                align: "end",
                minWidth: 176,
                items: controls.groups.flatMap((group, index) => [
                  ...(index ? [/** @type {const} */ ({ kind: "separator" })] : []),
                  ...group.map((value) => ({
                    id: value,
                    title: controls.states.find((option) => option.value === value)?.label ?? value,
                    detail:
                      stateCounts[value] === undefined ? undefined : String(stateCounts[value]),
                    checked:
                      value === "all"
                        ? selectedStates.length === 0
                        : selectedStates.includes(value),
                  })),
                ]),
              })
              if (!picked || current !== target) return
              selectedStates =
                picked === "all"
                  ? []
                  : selectedStates.includes(picked)
                    ? selectedStates.filter((state) => state !== picked)
                    : [...selectedStates, picked]
              return read()
            },
          }),
          ui.iconButton({
            key: "task-search-toggle",
            label: searchOpen ? "Close search" : "Search tasks",
            help: searchOpen ? "Close search" : "Search tasks",
            icon: "magnifying-glass",
            pressed: searchOpen,
            variant: "ghost",
            size: "small",
            onPress: () => {
              searchOpen = !searchOpen
              if (searchOpen) task.defer(() => search.Focus())
              else search.SetText("")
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
              keys: ["Escape"],
            })
          : null,
      ],
    )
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
        String(changed.Version()) + ":" + props.height + ":" + props.width,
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
              width: props.width,
              activityInk: mixTrackInk(
                Theme.Resolve("text-interactive"),
                Theme.Resolve("status-danger"),
              ),
            },
            detailActions,
          )
          const contentHeight = Math.max(150, props.height - (searchOpen ? 90 : 46))
          return ui.col({ key: "tasks", w: "full", h: "full", minH: 0, minW: 0, fill: "bg-base" }, [
            toolbar(props.width),
            inspectorOpen
              ? ui.splitPane(
                  {
                    key: "tasks-split",
                    dir: "vertical",
                    w: "full",
                    grow: 1,
                    minH: 0,
                    size: Math.max(
                      70,
                      contentHeight * inspectorRatio - controls.metrics.inspectorBar,
                    ),
                    minSize: 70,
                    maxSize: Math.max(70, contentHeight - 100),
                    onResize: (event) => {
                      if (typeof event.size !== "number") return
                      inspectorRatio = (event.size + controls.metrics.inspectorBar) / contentHeight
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

  /**
   * Open one task without relying on the current routed session. The caller supplies the
   * authoritative scoped session returned by the native task/trajectory readers.
   * @param {TaskScope} scope
   * @param {string} taskID
   */
  function openTask(scope, taskID) {
    if (!scope?.id || !scope.server || !scope.directory || !taskID) return
    request++
    target = scope
    scopeMode = "project"
    selectedID = taskID
    detail = undefined
    items = []
    count = undefined
    stateCounts = {}
    next = undefined
    listError = ""
    detailError = ""
    loading = false
    invalidated = false
    pending = false
    projectDirectory = ""
    changed.Fire()
    Layout.OpenPanel("tasks", { sessionId: scope.id })
    return read()
  }

  // Link handlers must be synchronous at registration time, but opening the task can use the
  // same bounded nativeDetail read as every other route. Review query parameters intentionally
  // remain plain task links until the native Changes route is available.
  ctx.AddLinkHandler({
    id: "lazers.tasks.native",
    priority: 100,
    match: (link) => link.href.startsWith(".lazers/tasks/"),
    exists: (link) => Boolean(nativeTaskLinkTarget(link.href)),
    open: (link) => {
      const parsed = nativeTaskLinkTarget(link.href)
      const serverID = /** @type {any} */ (link).server
      const session = link.sessionId ? Sessions.Get(link.sessionId, serverID) : Sessions.Routed()
      if (!parsed || !session?.id || !session.directory) return
      const scope = {
        id: session.id,
        server: session.serverId,
        directory: session.directory,
      }
      void rpc(scope, "nativeDetail", { sessionID: scope.id, taskID: parsed.reference })
        .then((result) => {
          if (
            result?.status === "found" &&
            (result.project?.id === parsed.projectID ||
              result.task?.provenance?.projectID === parsed.projectID)
          )
            openTask(scope, result.task.id)
        })
        .catch(() => {})
    },
  })
  /**
   * Open a task's Trajectory from another panel. The detail is the bounded read the inspector
   * makes; a task this session cannot read opens nothing.
   * @param {TaskScope} scope
   * @param {string} taskID
   */
  openTask.trajectory = async (scope, taskID) => {
    if (!scope?.id || !scope.server || !scope.directory || !taskID) return
    const found = await rpc(scope, "nativeDetail", { sessionID: scope.id, taskID }).catch(
      () => undefined,
    )
    if (found?.status === "found" && !task.signal.aborted) return openTrajectory(scope, found)
  }
  return openTask
}

module.exports = { registerTasks }
