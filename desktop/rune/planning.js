// @ts-check
/* global task */

const { projectLink } = require("./project-link")
const ui = require("@opencode/ui")
const { planning: metrics } = require("./ui-metrics")

const BODY = Object.freeze(/** @type {const} */ ({ size: metrics.body, wrap: true, shrink: true }))
const LABEL = Object.freeze(
  /** @type {const} */ ({
    size: metrics.sectionLabel,
    color: "text-weak",
    wrap: true,
    shrink: true,
  }),
)
const HEADING = Object.freeze(
  /** @type {const} */ ({ size: metrics.title, weight: "semibold", wrap: true, shrink: true }),
)

/** @param {string} value */
function humanState(value) {
  return value.replace(/[-_]/g, " ").replace(/^./, (letter) => letter.toUpperCase())
}

/** @param {string} value @returns {import("@opencode/ui").Color} */
function stateTone(value) {
  if (["ready", "tasked"].includes(value)) return "status-success"
  if (value === "abandoned") return "status-danger"
  if (["questions-open", "final-review", "in-review"].includes(value)) return "status-warning"
  return "text-weak"
}

/** @param {any} view */
function planningSections(view) {
  return Array.isArray(view?.sections) ? view.sections : []
}

/** @param {typeof import("@opencode/ui")} view @param {any} state @param {any} actions */
function renderPlanning(view, state, actions) {
  const plans = Array.isArray(state?.plans) ? state.plans : []
  const selectedID = state?.selectedID ?? null
  const loading = Boolean(state?.loading)
  const error = state?.error ? String(state.error) : ""
  const selected = state?.detail
  const retry = typeof actions?.refresh === "function" ? actions.refresh : () => {}
  const select = typeof actions?.select === "function" ? actions.select : () => {}
  const more = typeof actions?.more === "function" ? actions.more : () => {}
  const sections = planningSections(selected)

  const list = plans.length
    ? view.listbox(
        { key: "planning-list", label: "Plans", focusGroup: true, w: "full", gap: 4 },
        plans.map(
          /** @param {any} plan */ (plan) =>
            view.option(
              {
                key: "planning:" + plan.id,
                label: String(plan.title || "Untitled plan"),
                selected: plan.id === selectedID,
                onPress: () => select(plan.id),
                direction: "row",
                w: "full",
                px: 10,
                py: 8,
                gap: 8,
                radius: 6,
                align: "center",
                hover: "surface-hover",
              },
              [
                view.text(String(plan.title || "Untitled plan"), {
                  ...BODY,
                  grow: 1,
                  noWrap: true,
                }),
                view.row({ px: 6, py: 1, radius: 4, fill: "surface-hover" }, [
                  view.text(humanState(String(plan.state ?? "drafted")), {
                    size: metrics.chip,
                    color: stateTone(String(plan.state ?? "drafted")),
                    noWrap: true,
                  }),
                ]),
              ],
            ),
        ),
      )
    : !loading && !error
      ? view.text("No plan in this session yet. The Architect stores one when an ask needs it.", {
          ...LABEL,
          px: 4,
        })
      : null

  const detail =
    loading && !selected
      ? view.col({ key: "planning-loading", minH: 84, gap: 8, center: true }, [
          view.loader({}),
          view.text("Loading plan…", LABEL),
        ])
      : error && !selected
        ? view.col(
            { key: "planning-error", gap: 8, px: 12, py: 10, radius: 6, fill: "surface-1" },
            [
              view.text("Plan could not be loaded", { ...BODY, color: "status-danger" }),
              view.text(error, LABEL),
              view.button({ text: "Retry", variant: "outline", onPress: retry }),
            ],
          )
        : selected
          ? view.col({ key: "planning-detail", w: "full", gap: metrics.sectionGap }, [
              view.row({ w: "full", gap: 8, align: "center", wrap: true }, [
                view.text(String(selected.title || "Untitled plan"), HEADING),
                view.text(humanState(String(selected.state ?? "drafted")), {
                  ...LABEL,
                  color: stateTone(String(selected.state ?? "drafted")),
                }),
                view.text("r" + String(selected.revision ?? 0), LABEL),
              ]),
              ...sections.map(
                /** @param {any} section */ (section) =>
                  view.col({ key: "section:" + section.id, w: "full", gap: 4 }, [
                    view.text(section.title, { ...LABEL, weight: "semibold" }),
                    ...section.rows.map(
                      /** @param {any} row @param {number} index */ (row, index) =>
                        view.text(row.text, {
                          key: section.id + ":row:" + index,
                          ...BODY,
                          color:
                            row.tone === "warn"
                              ? "status-warning"
                              : row.tone === "muted"
                                ? "text-weak"
                                : "text-base",
                        }),
                    ),
                  ]),
              ),
            ])
          : null

  return view.col(
    {
      key: "planning",
      w: "full",
      h: "full",
      minW: 0,
      minH: 0,
      scrollY: true,
      gap: 12,
      px: 16,
      py: 12,
    },
    [
      view.row({ key: "planning-toolbar", w: "full", gap: 8, align: "center", wrap: true }, [
        view.text("Plans", { ...HEADING, grow: 1 }),
        view.button({ text: "Refresh", variant: "ghost", disabled: loading, onPress: retry }),
      ]),
      list,
      state?.next && !loading
        ? view.button({ key: "planning-more", text: "Load more", variant: "ghost", onPress: more })
        : null,
      error && selected ? view.text(error, { ...LABEL, color: "status-danger" }) : null,
      detail,
    ],
  )
}

/** @param {WindowContext} ctx */
function registerPlanning(ctx) {
  const { Layout, Server, Sessions } = ctx.services
  const changed = ctx.CreateSignal()
  /** @type {{id: string, server: string, directory: string} | undefined} */
  let target
  /** @type {any[]} */
  let plans = []
  /** @type {string | undefined} */
  let selectedID
  /** @type {any} */
  let detail
  /** @type {string | null | undefined} */
  let next
  let error = ""
  let loading = false
  let request = 0
  let invalidated = false
  let queued = false

  /** @param {NonNullable<typeof target>} scope @param {string} method @param {object} input */
  async function rpc(scope, method, input) {
    const result = await Server.RpcAsync("lz.planning", method, input, {
      server: scope.server,
      directory: scope.directory,
      timeout: 12,
    })
    if (!result.ok || !result.json || !("output" in result.json))
      throw new Error(result.error || "OpenCode could not load the plan (" + result.status + ").")
    return result.json.output
  }

  /** @param {boolean} [more] */
  async function read(more = false) {
    const scope = target
    if (!scope || (more && !next)) return
    const version = ++request
    invalidated = false
    loading = true
    error = ""
    changed.Fire()
    try {
      const result = await rpc(scope, "nativeList", {
        sessionID: scope.id,
        limit: 25,
        ...(more ? { after: next } : {}),
      })
      if (version !== request || task.signal.aborted) return
      const incoming = Array.isArray(result?.items) ? result.items : []
      plans = more ? plans.concat(incoming) : incoming
      next = result?.next ?? null
      selectedID ??= plans[0]?.id
      const loaded = selectedID
        ? await rpc(scope, "nativeDetail", { sessionID: scope.id, planningID: selectedID })
        : null
      if (version !== request || task.signal.aborted) return
      detail = loaded
      if (selectedID && !detail) error = "This plan is unavailable in this session."
    } catch (cause) {
      if (version === request && !task.signal.aborted)
        error = String(cause instanceof Error ? cause.message : cause)
    } finally {
      if (version === request && !task.signal.aborted) {
        loading = false
        changed.Fire()
        if (invalidated) invalidate()
      }
    }
  }

  function invalidate() {
    invalidated = true
    if (queued || loading || !target) return
    queued = true
    task.delay(0.12, () => {
      queued = false
      if (invalidated && !loading && target) void read()
    })
  }

  function clear() {
    request++
    target = undefined
    plans = []
    selectedID = undefined
    detail = undefined
    next = undefined
    error = ""
    loading = false
    invalidated = false
    queued = false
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

  const actions = {
    /** @param {string} id */
    select(id) {
      if (id === selectedID || loading) return
      selectedID = id
      detail = undefined
      void read()
    },
    more: () => {
      if (!loading) void read(true)
    },
    refresh: () => {
      if (!loading) invalidate()
    },
  }

  Server.OnEvent("rpc.lz.planning.changed").Connect((event) => {
    if (event.type !== "rpc.lz.planning.changed" || event.serverId !== target?.server) return
    const directory = event.data?.projectDirectory ?? event.data?.data?.projectDirectory
    if (directory && directory !== target.directory) return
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

  projectLink(
    ctx,
    "plans",
    /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
    async (scope, projectID, planningID, current) => {
      const resolved = await rpc(scope, "resolve", { planningID })
      if (
        !current() ||
        resolved?.status !== "found" ||
        resolved.projectKey !== projectID ||
        resolved.planningID !== planningID
      )
        return
      const plan = await rpc(scope, "nativeDetail", { sessionID: scope.id, planningID })
      if (!current() || plan?.id !== planningID) return
      clear()
      target = scope
      selectedID = planningID
      detail = plan
      changed.Fire()
      Layout.OpenPanel("plan", { sessionId: scope.id })
      invalidate()
    },
  )

  ctx.AddPanel({
    id: "plan",
    title: "Plan",
    description: "",
    order: 1001,
    icon: "task",
    width: 460,
    mobile: { title: "Plan", kind: "drawer", order: 20, icon: "task" },
    onFocus: activate,
    onClose: (props) => {
      if (target?.id === props.sessionId) clear()
    },
    render: (view, props) => {
      if (props.active && target?.id !== props.sessionId) task.defer(() => activate(props))
      return view.Memo(
        "lazers-plan:" + props.sessionId,
        String(changed.Version()) + ":" + props.width + ":" + props.height,
        () =>
          renderPlanning(
            ui,
            { plans, selectedID, detail, loading: !target || loading, error, next },
            actions,
          ),
      )
    },
  })
  ctx.AddCommand({
    id: "plan",
    title: "LAZERS: Plan",
    run: () => Layout.OpenPanel("plan"),
  })
}

module.exports = { registerPlanning, renderPlanning, planningSections }
