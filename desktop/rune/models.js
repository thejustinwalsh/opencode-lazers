// @ts-check
/* global task */

const ui = require("@opencode/ui")
const metrics = require("./ui-metrics").models

/**
 * Native Agents surface. The Solid panel had two very different jobs: inspect the decision
 * evidence and edit the routes LAZERS will use. Keeping those jobs in explicit tabs makes the
 * Rune port readable on narrow panes and avoids rebuilding a large chart for every assignment
 * change. Data is fetched once per selected session and only refreshed after an explicit action.
 */

/** @param {string} source */
function sourceLabel(source) {
  return source === "plugin-default"
    ? "LAZERS default"
    : source === "none"
      ? "Session model"
      : source
}

/** @param {string} value */
function displayRoute(value) {
  if (!value) return "Uses the session model"
  try {
    const route = typeof value === "string" ? JSON.parse(value) : value
    return [route.id, route.variant].filter(Boolean).join(" · ") || "Uses the session model"
  } catch {
    return String(value)
  }
}

/** @param {WindowContext} ctx */
function registerModels(ctx) {
  const { Menu, Models, Server, Sessions, Theme } = ctx.services
  const changed = ctx.CreateSignal()
  /** @type {{id: string, server: string, directory: string} | undefined} */
  let target
  let tab = "assignments"
  /** @type {string | null} */
  let personaFilter = null
  /** @type {string | null} */
  let taskKindFilter = null
  /** @type {any} */
  let data
  /** @type {any} */
  let priceData
  /** @type {any} */
  let comparisonData
  let error = ""
  let loading = false
  let request = 0

  /** @param {any} item */
  async function editPersona(item) {
    const scope = target
    if (!scope || !item) return
    const candidates = Models.List().slice(0, 100)
    const picked = await Menu.OpenAsync({
      anchorKey: "model-edit-" + item.persona,
      label: "Choose a model for " + (item.personaLabel || item.persona),
      minWidth: 300,
      items: candidates.map((candidate) => ({
        id: candidate.providerId + "\u0000" + candidate.modelId,
        title: candidate.name || candidate.modelId,
        detail: candidate.providerName || candidate.providerId,
      })),
    })
    if (!picked || scope !== target) return
    const [providerID, id] = picked.split("\u0000")
    if (!providerID || !id) return
    const layer = item.layers?.project
    const result = await Server.RpcAsync(
      "lazers.models",
      "configure",
      {
        sessionID: scope.id,
        target: { scope: "project" },
        persona: item.persona,
        ...(item.subjectKind ? { subjectKind: item.subjectKind } : {}),
        expectedRevision: layer?.revision ?? 0,
        route: { providerID, id },
      },
      { server: scope.server, directory: scope.directory, timeout: 12 },
    )
    if (!result.ok) {
      error = result.error || "The model route was not saved."
      changed.Fire()
      return
    }
    await read()
  }

  async function read() {
    const scope = target
    if (!scope) return
    const current = ++request
    loading = true
    error = ""
    changed.Fire()
    try {
      const result = await Server.RpcAsync(
        "lazers.models",
        "settings",
        {
          sessionID: scope.id,
        },
        { server: scope.server, directory: scope.directory, timeout: 12 },
      )
      if (!result.ok || !result.json || !("output" in result.json))
        throw new Error(result.error || "OpenCode could not load LAZERS agent assignments.")
      const [prices, comparison] = await Promise.all([
        Server.RpcAsync(
          "lazers.models",
          "priceSources",
          { sessionID: scope.id },
          {
            server: scope.server,
            directory: scope.directory,
            timeout: 12,
          },
        ),
        Server.RpcAsync(
          "lazers.models",
          "comparison",
          {
            sessionID: scope.id,
            filters: {
              persona: personaFilter,
              taskKind: taskKindFilter,
              period: { from: null, to: null },
            },
            limit: 50,
          },
          { server: scope.server, directory: scope.directory, timeout: 30 },
        ),
      ])
      if (current !== request || task.signal.aborted || scope !== target) return
      data = result.json.output
      priceData =
        prices.ok && prices.json && "output" in prices.json ? prices.json.output : undefined
      comparisonData =
        comparison.ok && comparison.json && "output" in comparison.json
          ? comparison.json.output
          : undefined
    } catch (cause) {
      if (current === request && !task.signal.aborted)
        error = String(cause instanceof Error ? cause.message : cause)
    } finally {
      if (current === request && !task.signal.aborted) {
        loading = false
        changed.Fire()
      }
    }
  }

  /** @param {{sessionId: string}} props */
  function activate(props) {
    const session = Sessions.Routed()
    if (!session || session.id !== props.sessionId) return
    const next = { id: session.id, server: session.serverId, directory: session.directory }
    if (
      !target ||
      target.id !== next.id ||
      target.server !== next.server ||
      target.directory !== next.directory
    ) {
      target = next
      data = undefined
      priceData = undefined
      comparisonData = undefined
      void read()
    }
  }

  Sessions.RoutedChanged.Connect((session) => {
    if (
      !session ||
      session.id !== target?.id ||
      session.serverId !== target?.server ||
      session.directory !== target?.directory
    ) {
      target = undefined
      data = undefined
      priceData = undefined
      comparisonData = undefined
      error = ""
      changed.Fire()
    }
  })
  Theme.Changed.Connect(() => changed.Fire())

  /** @param {any} persona */
  function routeText(persona) {
    const resolved = persona?.resolution
    return resolved?.status === "assigned" ? displayRoute(resolved.route) : "Uses the session model"
  }

  /** @param {any} item */
  function assignmentRow(item) {
    const route = routeText(item)
    const source =
      item?.resolution?.status === "assigned" ? item.resolution.provenance?.target?.scope : "none"
    return ui.row(
      {
        key: "agent-" + item.persona,
        w: "full",
        minW: 0,
        gap: 8,
        px: 12,
        py: 9,
        align: "center",
        fill: "surface-1",
        radius: 5,
      },
      [
        ui.icon("code", { size: 13, color: "icon-weak" }),
        ui.col({ grow: 1, minW: 0, gap: 2 }, [
          ui.text(item.personaLabel || item.persona, {
            size: 13,
            weight: "semibold",
            shrink: true,
            wrap: true,
          }),
          ui.text(route, { size: 12, color: "text-weak", shrink: true, wrap: true }),
        ]),
        ui.text(sourceLabel(source), { size: 11, color: "text-weak", noWrap: true }),
        ui.button({
          key: "model-edit-" + item.persona,
          text: "Change",
          variant: "ghost",
          size: "small",
          onPress: () => void editPersona(item),
        }),
      ],
    )
  }

  function assignments() {
    const personas = /** @type {any[]} */ (Array.isArray(data?.personas) ? data.personas : [])
    const agents = /** @type {any[]} */ (Array.isArray(data?.agents) ? data.agents : [])
    return ui.col(
      {
        key: "models-assignments",
        w: "full",
        minH: 0,
        minW: 0,
        gap: 8,
        scrollY: true,
        px: 12,
        pb: 16,
      },
      [
        ui.col({ key: "models-assignment-intro", gap: 4, py: 6 }, [
          ui.text("LAZERS agents", { size: 14, weight: "semibold" }),
          ui.text(
            "These routes are used when LAZERS starts Architect, Implementor, Auditor and Verifier work.",
            { size: 12, color: "text-weak", wrap: true, shrink: true },
          ),
        ]),
        ...agents.map((agent) =>
          ui.row(
            {
              key: "native-" + agent.agentID,
              w: "full",
              minW: 0,
              gap: 8,
              px: 12,
              py: 9,
              align: "center",
              fill: "surface-1",
              radius: 5,
            },
            [
              ui.icon("brain", { size: 13, color: "icon-weak" }),
              ui.col({ grow: 1, minW: 0, gap: 2 }, [
                ui.text(agent.label || agent.agentID, {
                  size: 13,
                  weight: "semibold",
                  shrink: true,
                  wrap: true,
                }),
                ui.text(displayRoute(agent.model), {
                  size: 12,
                  color: "text-weak",
                  shrink: true,
                  wrap: true,
                }),
              ]),
              ui.text(sourceLabel(agent.source), { size: 11, color: "text-weak", noWrap: true }),
            ],
          ),
        ),
        ...personas.map(assignmentRow),
        personas.length === 0 && agents.length === 0
          ? ui.text("No saved routes are available for this session.", {
              size: 12,
              color: "text-weak",
              wrap: true,
            })
          : null,
      ],
    )
  }

  function compare() {
    const sources = priceData?.access ? Object.entries(priceData.access) : []
    const overview = comparisonData?.overview
    const rows = /** @type {any[]} */ (
      Array.isArray(comparisonData?.rows?.rows) ? comparisonData.rows.rows : []
    )
    const points = /** @type {any[]} */ (
      Array.isArray(overview?.graph?.points) ? overview.graph.points : []
    )
    /** @param {unknown} value */
    const money = (value) => (value == null ? "" : "$" + Number(value).toFixed(2))
    /** @param {unknown} value */
    const integer = (value) => (value == null ? "" : Number(value).toLocaleString())
    return ui.col(
      {
        key: "models-compare",
        w: "full",
        minH: 0,
        minW: 0,
        gap: 10,
        scrollY: true,
        px: 12,
        pb: 16,
      },
      [
        ui.col({ key: "models-compare-intro", gap: 4, py: 6 }, [
          ui.text("Model comparison", { size: metrics.title, weight: "semibold" }),
          ui.text(
            overview
              ? `${integer(overview.configurationCount)} configurations · ${integer(overview.context?.classification?.classifiedTaskCount)} classified tasks`
              : "Decision evidence is loading…",
            { size: metrics.warning, color: "text-weak", wrap: true, shrink: true },
          ),
        ]),
        ui.col({ key: "models-chart", gap: 6 }, [
          ui.text("Observed runs", { size: metrics.warning, color: "text-weak" }),
          ...points.slice(0, 50).map((point) => {
            const ratio =
              points.length > 1
                ? Math.max(
                    0.08,
                    point.tokensPerAcceptedTask /
                      Math.max(...points.map((entry) => entry.tokensPerAcceptedTask || 1)),
                  )
                : 0.5
            const evidence = [
              point.tokensPerAcceptedTask == null
                ? null
                : `${integer(point.tokensPerAcceptedTask)} tokens / accepted task`,
              point.currentMarketUSDPerAcceptedTask == null
                ? null
                : `${money(point.currentMarketUSDPerAcceptedTask)} / accepted task`,
            ]
              .filter(Boolean)
              .join(" · ")
            return ui.col(
              {
                key: "point-" + point.configurationID,
                gap: 3,
                px: 10,
                py: 7,
                fill: "surface-1",
                radius: 5,
              },
              [
                ui.row({ w: "full", minW: 0, gap: 8, align: "center" }, [
                  ui.text(point.label, {
                    size: 12,
                    weight: "semibold",
                    grow: 1,
                    shrink: true,
                    wrap: true,
                  }),
                  point.currentMarketUSDPerAcceptedTask == null
                    ? null
                    : ui.text(`${money(point.currentMarketUSDPerAcceptedTask)} / accepted task`, {
                        size: 11,
                        color: "text-weak",
                        noWrap: true,
                      }),
                ]),
                ui.row({ w: "full", h: 4, radius: 3, fill: "surface-2" }, [
                  ui.col({
                    w: Math.max(20, Math.round(ratio * 300)),
                    h: 4,
                    radius: 3,
                    fill: "text-interactive",
                  }),
                ]),
                ui.text(
                  `${evidence}${evidence ? " · " : ""}${integer(point.acceptedTaskCount)} accepted`,
                  { size: 11, color: "text-weak" },
                ),
              ],
            )
          }),
          points.length === 0
            ? ui.text("No accepted model observations are available for this filter.", {
                size: 12,
                color: "text-weak",
                wrap: true,
              })
            : null,
        ]),
        ui.col({ key: "models-table", gap: 6 }, [
          ui.text("Measured configurations", { size: metrics.warning, color: "text-weak" }),
          ...rows.slice(0, 50).map((row) => {
            const efficiency = row.efficiency || {}
            const price = row.configuration?.currentPrice
            const priceText = price?.source
              ? `${price.source}${price.freshness === "stale" ? " · out of date" : ""}`
              : ""
            const evidence = [
              efficiency.tokensPerAcceptedTask == null
                ? "Tokens unavailable"
                : `${integer(efficiency.tokensPerAcceptedTask)} tokens / accepted task`,
              efficiency.currentMarketUSDPerAcceptedTask == null
                ? null
                : `${money(efficiency.currentMarketUSDPerAcceptedTask)} / accepted task`,
            ]
              .filter(Boolean)
              .join(" · ")
            return ui.col(
              {
                key: "row-" + row.configuration.configurationID,
                gap: 3,
                px: 10,
                py: 7,
                fill: "surface-1",
                radius: 5,
              },
              [
                ui.row({ w: "full", minW: 0, gap: 8 }, [
                  ui.text(row.configuration.label, {
                    size: 12,
                    weight: "semibold",
                    grow: 1,
                    shrink: true,
                    wrap: true,
                  }),
                  ui.text(`${integer(row.cohort.acceptedTaskCount)} accepted`, {
                    size: 11,
                    color: "text-weak",
                  }),
                ]),
                ui.text(evidence, { size: 11, color: "text-weak", wrap: true }),
                priceText ? ui.text(priceText, { size: 11, color: "text-weak" }) : null,
              ],
            )
          }),
        ]),
        ui.col({ key: "models-price-sources", gap: 6 }, [
          ui.text("Price sources", { size: 12, color: "text-weak" }),
          ...sources.map(([name, value]) =>
            ui.row(
              {
                key: "price-" + name,
                w: "full",
                gap: 8,
                px: 10,
                py: 7,
                fill: "surface-1",
                radius: 5,
              },
              [
                ui.text(name, { size: 12, grow: 1, shrink: true }),
                ui.text(String(value), { size: 12, color: "text-weak" }),
              ],
            ),
          ),
        ]),
      ],
    )
  }

  /** @param {"persona" | "taskKind"} kind */
  async function chooseFilter(kind) {
    const options =
      kind === "persona"
        ? [
            ["", "All personas"],
            ["ui", "UI"],
            ["systems", "Systems"],
            ["small-refactoring", "Refactor"],
          ]
        : [
            ["", "All kinds"],
            ["bug-repair", "Bug repair"],
            ["feature-implementation", "Feature implementation"],
            ["refactoring", "Refactoring"],
            ["testing", "Testing"],
            ["documentation", "Documentation"],
            ["maintenance", "Maintenance"],
          ]
    const picked = await Menu.OpenAsync({
      anchorKey: "models-filter-" + kind,
      label: kind === "persona" ? "Persona filter" : "Task kind filter",
      items: options.map(([id, title]) => ({
        id,
        title,
        checked: (kind === "persona" ? personaFilter : taskKindFilter) === (id || null),
      })),
    })
    if (picked === null || picked === undefined) return
    if (kind === "persona") personaFilter = picked || null
    else taskKindFilter = picked || null
    await read()
  }

  ctx.AddPanel({
    id: "models",
    title: "Agents",
    description: "Review LAZERS agent routes and model evidence.",
    icon: "models",
    width: 460,
    mobile: { title: "Agents", kind: "drawer", order: 20, icon: "models" },
    onFocus: activate,
    onClose: (props) => {
      if (target?.id === props.sessionId) target = undefined
    },
    render: (view, props) => {
      if (props.active && target?.id !== props.sessionId) task.defer(() => activate(props))
      return view.Memo(
        "lazers-models:" + props.sessionId,
        String(changed.Version()) + ":" + props.width + ":" + props.height,
        () => {
          const body = error
            ? ui.col({ key: "models-error", w: "full", gap: 8, px: 16, py: 16 }, [
                ui.text("Agents could not be loaded", {
                  size: 13,
                  weight: "semibold",
                  color: "status-danger",
                }),
                ui.text(error, { size: 12, color: "text-weak", wrap: true, shrink: true }),
                ui.button({ text: "Retry", variant: "outline", onPress: () => void read() }),
              ])
            : loading && !data
              ? ui.col({ key: "models-loading", w: "full", minH: 100, gap: 8, center: true }, [
                  ui.loader({}),
                  ui.text("Loading agent routes…", { size: 12, color: "text-weak" }),
                ])
              : tab === "assignments"
                ? assignments()
                : compare()
          return ui.col(
            { key: "models", w: "full", h: "full", minH: 0, minW: 0, fill: "bg-base" },
            [
              ui.row(
                {
                  key: "models-toolbar",
                  w: "full",
                  gap: 6,
                  px: 16,
                  pt: 12,
                  pb: 8,
                  align: "center",
                },
                [
                  ui.text("Agents", { size: 15, weight: "semibold" }),
                  ui.col({ grow: 1, minW: 0 }),
                  ui.button({
                    text: "Refresh",
                    variant: "ghost-muted",
                    size: "small",
                    onPress: () => void read(),
                  }),
                ],
              ),
              ui.row({ key: "models-tabs", w: "full", gap: 0, px: 12, pb: 8 }, [
                ui.button({
                  text: "Compare",
                  variant: tab === "compare" ? "ghost-muted" : "ghost",
                  size: "small",
                  onPress: () => {
                    tab = "compare"
                    changed.Fire()
                  },
                }),
                ui.button({
                  text: "Assignments",
                  variant: tab === "assignments" ? "ghost-muted" : "ghost",
                  size: "small",
                  onPress: () => {
                    tab = "assignments"
                    changed.Fire()
                  },
                }),
              ]),
              tab === "compare"
                ? ui.row({ key: "models-filters", w: "full", gap: 6, px: 12, pb: 8, wrap: true }, [
                    ui.button({
                      key: "models-filter-persona",
                      text: personaFilter || "All personas",
                      variant: "ghost",
                      size: "small",
                      onPress: () => void chooseFilter("persona"),
                    }),
                    ui.button({
                      key: "models-filter-task",
                      text: taskKindFilter || "All kinds",
                      variant: "ghost",
                      size: "small",
                      onPress: () => void chooseFilter("taskKind"),
                    }),
                  ])
                : null,
              body,
            ],
          )
        },
      )
    },
  })
}

module.exports = { registerModels }
