// @ts-check
/* global task */

const { projectLink } = require("./project-link")
const ui = require("@opencode/ui")
const { planning: metrics } = require("./ui-metrics")

const { textControl } = require("./task-detail")
const LABEL = /** @type {const} */ ({ size: 12, color: "text-weak", wrap: true, shrink: true })
const TITLE = /** @type {const} */ ({
  size: metrics.title,
  weight: "semibold",
  wrap: true,
  shrink: true,
})
/** @param {string} value */
function human(value) {
  const words = value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[-_]/g, " ")
    .toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}
// Older drafts often enumerate steps inline. Only promote a continuous sequence in plain prose.
/** @param {unknown} source */
function objective(source) {
  if (typeof source !== "string" || /[\r\n`*~\[\]<>]/.test(source) || !source.includes(" (1) "))
    return source
  const items = source.split(/ \((\d+)\) /)
  if (items.length < 5) return source
  for (let i = 1; i < items.length; i += 2) {
    if (items[i] !== String((i + 1) / 2) || !items[i + 1]?.trim()) return source
  }
  return source.replace(/ \((\d+)\) /g, (_, n) => (n === "1" ? "\n\n" : "\n") + n + ". ")
}
/** @param {string} key @param {unknown} source */
function prose(key, source) {
  return typeof source === "string" && source.trim()
    ? ui.markdown({ key, source, w: "full", minW: 0, size: metrics.body, lineHeight: 20 })
    : null
}
/** @param {string} value @param {import("@opencode/ui").Color} [color] */
function tag(value, color = "text-weak") {
  return ui.row({ radius: 5, px: 6, py: 3, fill: "surface-1", shrink: true, minW: 0 }, [
    ui.text(value, { ...LABEL, size: metrics.chip, color, weight: "medium" }),
  ])
}
/** @param {string} value */
function status(value) {
  const color = ["ready", "tasked", "reviewed", "answered", "revised"].includes(value)
    ? "status-success"
    : ["blocker", "abandoned", "not-run"].includes(value)
      ? "status-danger"
      : ["major", "questions-open", "contested", "open"].includes(value)
        ? "status-warning"
        : "text-weak"
  return ui.row({ align: "center", gap: 6 }, [
    ui.box({ w: 6, h: 6, radius: 3, fill: color }),
    ui.text(human(value), { ...LABEL, color }),
  ])
}
/** @param {string} title @param {number} count */
function heading(title, count) {
  return ui.row({ align: "center", gap: 7 }, [ui.text(title, TITLE), tag(String(count))])
}
/** @param {any} state @param {any} actions */
function renderPlanning(state, actions) {
  const { plans, selectedID, detail: plan, loading, error, next, tab, expanded } = state
  const body = plan?.body
  const findings = plan?.findings ?? []
  const reviews = plan?.reviews ?? []
  const questions = plan?.questions ?? []
  const decisions = body?.openDecisions ?? []
  const history = expanded.has("history") || !plan
  const compact = state.width < 375
  const pad = compact ? 12 : 16
  /** @param {string} key @param {string} text */
  function toggle(key, text) {
    return textControl({
      key,
      text,
      startIcon: expanded.has(key) ? "chevron-down" : "chevron-right",
      onPress: () => actions.toggle(key),
    })
  }
  /** @param {any} issue @param {number} index */
  function problem(issue, index) {
    return ui.text([issue.path, issue.message ?? issue.detail].filter(Boolean).join(" · "), {
      ...LABEL,
      key: "issue:" + index,
      color: "status-warning",
    })
  }
  /** @param {any} item */
  function question(item) {
    return ui.col({ key: item.id, w: "full", gap: 6, fill: "surface-1", radius: 8, pad: 12 }, [
      ui.row({ align: "center", gap: 8, wrap: true }, [
        status(item.route === "merged" ? "merged" : item.answer ? "answered" : "open"),
        item.route && !["merged", "open", "owner-answered"].includes(item.route)
          ? ui.text(human(item.route), LABEL)
          : null,
        item.source ? ui.text(human(item.source), LABEL) : null,
      ]),
      prose("question", item.question),
      item.answer
        ? prose("answer", item.answer)
        : item.options?.length
          ? prose("options", "- " + item.options.join("\n- "))
          : null,
    ])
  }
  function overview() {
    const all = [...decisions, ...questions]
    const pending = all.filter(
      (item) => !item.answer && (!item.route || item.route === "owner" || item.route === "open"),
    )
    const resolved = all.filter((item) => item.answer || item.route === "merged")

    const assigned = new Map(
      (plan.tasked ?? []).map(/** @param {any} item */ (item) => [item.draftID, item]),
    )
    const assumptions = body.assumptions ?? []
    const context = (body.ask && body.ask !== body.plan?.objective) || assumptions.length
    return [
      ui.row({ gap: 6, align: "center", wrap: true }, [
        body.plan?.workspaceMode ? tag(human(body.plan.workspaceMode)) : null,
        body.plan?.priority ? tag("Priority " + body.plan.priority) : null,
        body.plan?.delivery?.mergePolicy
          ? tag(human(body.plan.delivery.mergePolicy) + " merge")
          : null,
      ]),
      prose("objective", objective(body.plan?.objective ?? body.ask)),
      context ? toggle("context", "Request & assumptions") : null,
      expanded.has("context")
        ? ui.col({ w: "full", gap: 8 }, [
            body.ask !== body.plan?.objective ? prose("ask", body.ask) : null,
            ...assumptions.map(
              /** @param {string} line @param {number} i */ (line, i) =>
                prose("assumption:" + i, "- " + line),
            ),
          ])
        : null,
      ...(plan.validation?.plan ?? []).map(problem),
      ...pending.map(question),
      ui.divider(),
      heading("Tasks", body.tasks.length),
      ...body.tasks.map(
        /** @param {any} draft @param {number} index */ (draft, index) => {
          const id = draft.draftID
          const record = assigned.get(id)
          const checks = Array.isArray(draft.proposal?.acceptance) ? draft.proposal.acceptance : []
          const problems = [
            ...(plan.validation?.drafts?.[id] ?? []),
            ...(plan.validation?.graph ?? []).filter(/** @param {any} p */ (p) => p.draftID === id),
          ]
          const commands = Array.isArray(draft.proposal?.verification)
            ? draft.proposal.verification.filter(
                /** @param {any} check */ (check) => typeof check?.command === "string",
              )
            : []
          const verifyKey = "verification:" + id
          const edits = record?.changedFields ?? []
          const checkKey = "checks:" + id
          const editKey = "edits:" + id
          return ui.col({ key: "draft:" + id, gap: 7, w: "full", minW: 0 }, [
            index ? ui.divider() : null,
            ui.row({ align: "center", gap: 8, w: "full" }, [
              tag(String(index + 1).padStart(2, "0"), "text-interactive"),
              ui.text(human(id), { ...TITLE, grow: 1, minW: 0, size: 13 }),
              record?.reference
                ? textControl({
                    key: "task:" + id,
                    text: record.reference,
                    color: "text-interactive",
                    endIcon: "arrow-up-right",
                    onPress: () => actions.open(record.reference),
                  })
                : null,
            ]),
            draft.dependsOn?.length
              ? ui.row({ gap: 6, wrap: true, align: "center" }, [
                  ui.text("After", LABEL),
                  ...draft.dependsOn.map(
                    /** @param {string} dep */ (dep) =>
                      tag(assigned.get(dep)?.reference ?? human(dep)),
                  ),
                ])
              : null,
            prose("objective:" + id, objective(draft.proposal?.objective)),
            ...problems.map(problem),
            checks.length || commands.length || edits.length
              ? ui.row({ align: "center", gap: 10, wrap: true }, [
                  checks.length ? toggle(checkKey, "Acceptance (" + checks.length + ")") : null,
                  commands.length
                    ? toggle(verifyKey, "Verification (" + commands.length + ")")
                    : null,
                  edits.length
                    ? toggle(editKey, "Changed after review (" + edits.length + ")")
                    : null,
                ])
              : null,
            expanded.has(checkKey)
              ? ui.col(
                  { w: "full", gap: 8 },
                  checks.map(
                    /** @param {any} check @param {number} i */ (check, i) =>
                      ui.row({ key: "check:" + i, w: "full", align: "start", gap: 8 }, [
                        ui.text(String(i + 1) + ".", { ...LABEL, py: 3 }),
                        ui.col({ grow: 1, minW: 0 }, [
                          prose("criterion:" + i, check?.assertion ?? check),
                        ]),
                      ]),
                  ),
                )
              : null,
            expanded.has(verifyKey)
              ? ui.col(
                  { w: "full", gap: 6 },
                  commands.map(
                    /** @param {any} check @param {number} i */ (check, i) => {
                      const fence = "```" + (check.command.match(/`/g)?.join("") ?? "")
                      return prose("command:" + i, fence + "sh\n" + check.command + "\n" + fence)
                    },
                  ),
                )
              : null,
            expanded.has(editKey)
              ? ui.row(
                  { gap: 5, wrap: true },
                  edits.map(
                    /** @param {string} field */ (field) => tag(human(field), "status-warning"),
                  ),
                )
              : null,
          ])
        },
      ),
      resolved.length ? ui.divider() : null,
      resolved.length
        ? toggle("decisions", "Past questions & decisions (" + resolved.length + ")")
        : null,
      ...(expanded.has("decisions") ? resolved.map(question) : []),
    ]
  }
  function feedback() {
    const current = findings.filter(
      /** @param {any} item */ (item) => !item.stale && item.resolution === "open",
    )
    const past = findings.filter(
      /** @param {any} item */ (item) => item.stale || item.resolution !== "open",
    )
    return [current, past].flatMap((group, index) =>
      group.length
        ? [
            heading(index ? "Review history" : "Open findings", group.length),
            ...group.map(
              /** @param {any} item */ (item) =>
                ui.col({ key: item.id, w: "full", gap: 7 }, [
                  ui.row({ gap: 8, align: "center", wrap: true }, [
                    item.severity ? status(item.severity) : null,
                    ui.text(human(item.source), LABEL),
                    item.field ? tag(human(item.field)) : null,
                    tag("r" + item.revision),
                    item.stale ? tag("Stale") : null,
                    index ? tag(human(item.resolution)) : null,
                  ]),
                  item.draftId && body.tasks.length > 1
                    ? ui.text(human(item.draftId), { ...LABEL, weight: "medium" })
                    : null,
                  prose("finding:" + item.id, item.what),
                  ui.divider(),
                ]),
            ),
          ]
        : [],
    )
  }
  /** @param {number} n */
  function tokens(n) {
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",") + " tokens"
  }
  /** @param {number} ms */
  function duration(ms) {
    const seconds = Math.round(ms / 1000)
    if (seconds < 60) return seconds + " s"
    const minutes = Math.floor(seconds / 60)
    return minutes >= 60
      ? Math.floor(minutes / 60) + " h " + (minutes % 60) + " min"
      : minutes + " min " + (seconds % 60) + " s"
  }
  function passes() {
    return reviews
      .slice()
      .reverse()
      .map(
        /** @param {any} review */ (review) => {
          const total = review.agents.reduce(
            /** @param {number} n @param {any} agent */ (n, agent) => n + agent.tokens,
            0,
          )
          return ui.col({ key: review.id, w: "full", gap: 10 }, [
            ui.row({ align: "center", gap: 8, wrap: true }, [
              ui.text(review.stage === "final" ? "Final review" : "Review", TITLE),
              tag("r" + review.revision),
              total ? ui.text(tokens(total), LABEL) : null,
              review.costUSD !== undefined ? ui.text("$" + review.costUSD.toFixed(2), LABEL) : null,
            ]),
            ...review.agents.map(
              /** @param {any} agent */ (agent) =>
                ui.col({ key: agent.agent, w: "full", gap: 4 }, [
                  ui.row({ align: "center", gap: 8, w: "full" }, [
                    ui.text(human(agent.agent), { ...TITLE, grow: 1, size: 13 }),
                    status(agent.status),
                  ]),
                  ui.row({ gap: 10, wrap: true }, [
                    ui.text(
                      agent.attempts + (agent.attempts === 1 ? " attempt" : " attempts"),
                      LABEL,
                    ),
                    ui.text(tokens(agent.tokens), LABEL),
                    ui.text(duration(agent.durationMs), LABEL),
                  ]),
                  total
                    ? ui.row({ w: "full", h: 3, fill: "surface-1", radius: 2 }, [
                        ui.box({
                          w: /** @type {`${number}%`} */ ((agent.tokens / total) * 100 + "%"),
                          h: 3,
                          radius: 2,
                          fill: "text-interactive",
                        }),
                      ])
                    : null,
                  prose("reason", agent.reason),
                ]),
            ),
            ui.divider(),
          ])
        },
      )
  }
  const tabs = [{ id: "overview", label: "Overview" }]
  if (findings.length)
    tabs.push({ id: "findings", label: compact ? "Findings" : "Findings " + findings.length })
  if (reviews.length)
    tabs.push({ id: "reviews", label: compact ? "Reviews" : "Reviews " + reviews.length })
  const active = tabs.some((t) => t.id === tab) ? tab : "overview"
  return ui.col({ key: "planning", w: "full", h: "full", minW: 0, minH: 0 }, [
    ui.row({ w: "full", align: "center", gap: 8, px: pad, py: 8 }, [
      plans.length > 1 || next
        ? toggle("history", "Plans (" + plans.length + (next ? "+" : "") + ")")
        : ui.icon("task", { size: 14, color: "icon-weak" }),
      plan ? status(plan.state) : null,
      plan ? tag("r" + plan.revision) : null,
      ui.box({ grow: 1, minW: 0 }),
      ui.iconButton({
        key: "refresh",
        icon: "refresh",
        label: "Refresh plans",
        size: "small",
        onPress: actions.refresh,
        disabled: loading,
      }),
    ]),
    history && plans.length
      ? ui.col({ maxH: 208, scrollY: true, w: "full", px: pad, gap: 3 }, [
          ...plans.map(
            /** @param {any} row */ (row) =>
              ui.option(
                {
                  key: "planning:" + row.id,
                  label: row.title,
                  selected: row.id === selectedID,
                  w: "full",
                  px: 8,
                  py: 6,
                  radius: 5,
                  fill: row.id === selectedID ? "surface-1" : undefined,
                  hover: "surface-hover",
                  onPress: () => actions.select(row.id),
                },
                [ui.text(row.title, { size: 13, wrap: true })],
              ),
          ),
          next
            ? ui.button({
                key: "planning-more",
                text: "Load more",
                variant: "ghost",
                onPress: actions.more,
                disabled: loading,
              })
            : null,
        ])
      : null,
    plan
      ? ui.col({ w: "full", px: pad, py: 6 }, [
          ui.text(plan.title, { ...TITLE, size: compact ? 15 : 17 }),
        ])
      : null,
    tabs.length > 1
      ? ui.tabs({
          key: "plan-tabs",
          label: "Plan sections",
          value: active,
          w: "full",
          px: pad,
          variant: "underline",
          items: tabs,
          onChange: (event) => actions.tab(event.value),
        })
      : null,
    ui.divider(),
    ui.col(
      {
        key: "planning-detail:" + selectedID + ":" + active,
        w: "full",
        minH: 0,
        grow: 1,
        scrollY: true,
        gap: 12,
        px: pad,
        py: 14,
      },
      [
        error ? ui.text(error, { ...LABEL, color: "status-danger" }) : null,
        loading && !plan ? ui.loader({}) : null,
        !loading && !plan && !error ? ui.text("No plans in this session.", LABEL) : null,
        ...(body
          ? active === "findings"
            ? feedback()
            : active === "reviews"
              ? passes()
              : overview()
          : []),
      ],
    ),
  ])
}

/** @param {WindowContext} ctx @param {(scope:{id:string,server:string,directory:string}, reference:string)=>unknown} openTask */
function registerPlanning(ctx, openTask) {
  let tab = "overview"
  const expanded = new Set()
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
    tab = "overview"
    expanded.clear()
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
    /** @param {string} key */
    toggle(key) {
      if (!expanded.delete(key)) expanded.add(key)
      changed.Fire()
    },
    /** @param {string} value */
    tab(value) {
      tab = value
      changed.Fire()
    },
    /** @param {string} reference */
    open(reference) {
      if (target) openTask(target, reference)
    },
    /** @param {string} id */
    select(id) {
      if (id === selectedID || loading) return
      tab = "overview"
      expanded.clear()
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
            {
              width: props.width,
              tab,
              expanded,
              plans,
              selectedID,
              detail,
              loading: !target || loading,
              error,
              next,
            },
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

module.exports = { registerPlanning }
