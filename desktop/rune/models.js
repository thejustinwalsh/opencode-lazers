// @ts-check
/* global task */

const ui = require("@opencode/ui")
const metrics = require("./ui-metrics").models
const { createRadarStreamManager } = require("./radar-streams")
const modelSources = require("./models-sources")
const {
  layoutChart,
  layoutRanking,
  RANK_ROW_HEIGHT,
  RANK_VISIBLE_ROWS,
  formatAxisMoney,
  formatAxisTokens,
  paretoFrontier,
} = require("./model-chart-layout")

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

/** @param {WindowContext} ctx @param {{dashboard?: boolean, visible?: () => boolean, canClose?: (request: any) => boolean}} [options] */
function registerModels(ctx, options = {}) {
  const { Layout, Menu, Models, Server, Sessions, Theme } = ctx.services
  const streams = createRadarStreamManager(ctx, {
    columns: modelSources.columns,
    canClose: options.canClose,
    visible: () => {
      if (!target) return false
      if (options.dashboard) return options.visible ? options.visible() : true
      const state = Layout.PanelState("models", target.id)
      return state === undefined || state === "selected" || state === "visible"
    },
  })
  const changed = ctx.CreateSignal()
  /** @type {{id: string, server: string, directory: string} | undefined} */
  let target
  /** @type {any} */
  let dashboardOperator
  /** @type {any} */
  let dashboardRegistry
  let tab = "compare"
  /** @type {string | null} */
  let personaFilter = null
  /** @type {string | null} */
  let taskKindFilter = null
  let compareMode = "benchmark"
  let projectedRanking = true
  let freeModelsOpen = false
  /** @type {any} */
  let data
  let settingsError = ""
  /** @type {any} */
  let comparisonData
  /** @type {any} */
  let selectedComparison
  /** @type {any} */
  let selectedAssignment
  /** @type {{providerID: string, id: string, variant?: string | null} | null} */
  let assignmentDraft = null
  /** @type {{providerID: string, id: string, variant?: string | null} | null} */
  let assignmentOriginal = null
  let assignmentScope = "project"
  let assignmentError = ""
  let historyOpen = false
  let catalogOpen = false
  let catalogLoading = false
  let catalogVisible = 25
  let manualRouteOpen = false
  const providerEditor = ctx.CreateEditor()
  const modelEditor = ctx.CreateEditor()
  const variantEditor = ctx.CreateEditor()
  let error = ""
  let loading = false
  let request = 0
  let panelWidth = 420
  let streamRequest = 0
  /** @type {{view: any, benchmark: any[], catalog: any[], points: any[]}} */
  const streamData = { view: undefined, benchmark: [], catalog: [], points: [] }

  /** @param {any[]} rows @param {string} source */
  function onModelStreamChange(rows, source) {
    if (source === "models.view") streamData.view = rows[0]
    else if (source === "models.benchmark") streamData.benchmark = rows
    else if (source === "models.catalog") streamData.catalog = rows
    else if (source === "models.points") streamData.points = rows
    const view = streamData.view
    if (!view) return
    const projected = streamData.catalog
      .filter((row) => typeof row.cost_per_task === "number" && typeof row.score === "number")
      .map((row) => ({
        ...(row.detail || {}),
        id: row.entry_key,
        label: row.label,
        x: Number(row.cost_per_task),
        y: Number(row.score),
        frontier: Boolean(row.frontier),
      }))
    comparisonData = {
      overview: {
        configurationCount: view.entry_count,
        context: view.context,
        graph: {
          points: streamData.points
            .map((row) => ({
              ...(row.point || {}),
              configurationID: row.configuration_id,
              label: row.display_label || row.label,
              tokensPerAcceptedTask: row.x,
              currentMarketUSDPerAcceptedTask: row.y,
              frontier: row.frontier,
              cost: row.cost,
            }))
            .filter((point) => point.configurationID),
        },
      },
      rows: { rows: streamData.points.map((row) => row.inspection).filter(Boolean) },
      benchmark: {
        points: streamData.benchmark
          .filter((row) => row.kind === "point")
          .map((row) => row.detail)
          .filter(Boolean),
        summary: view.benchmark,
      },
      catalog: streamData.catalog.map((row) => row.detail).filter(Boolean),
      projected,
    }
    changed.Fire()
  }

  function dashboardDirectory() {
    if (dashboardOperator?.kind !== "project") return target?.directory || ""
    const project = dashboardRegistry?.coverage?.projects?.find(
      (/** @type {any} */ item) => item.key === dashboardOperator.key,
    )
    return project?.checkouts?.find((/** @type {any} */ item) => item.loaded)?.directory || ""
  }

  function dashboardSettingsOwner() {
    if (!options.dashboard || !dashboardRegistry?.coverage?.projects) return undefined
    const projects = dashboardRegistry.coverage.projects
    const selected =
      dashboardOperator?.kind === "project"
        ? projects.find((/** @type {any} */ item) => item.key === dashboardOperator.key)
        : projects.find((/** @type {any} */ item) =>
            item.checkouts?.some((/** @type {any} */ checkout) => checkout.loaded),
          )
    const directory = selected?.checkouts?.find((/** @type {any} */ item) => item.loaded)?.directory
    return selected?.key && directory
      ? { kind: "project", key: selected.key, directory }
      : undefined
  }

  function requestDirectory() {
    return options.dashboard ? dashboardDirectory() : target?.directory || ""
  }

  /** @param {{id: string, server: string, directory: string}} scope */
  async function readModelStreams(scope) {
    const streamVersion = ++streamRequest
    streams.closeAll()
    streamData.view = undefined
    streamData.benchmark = []
    streamData.catalog = []
    catalogVisible = 25
    streamData.points = []
    comparisonData = undefined
    const onStreamChange = (/** @type {any[]} */ rows, /** @type {string} */ source) => {
      if (streamVersion === streamRequest && (source !== "models.catalog" || catalogVisible === 25))
        onModelStreamChange(rows, source)
    }
    const streamScope = scope
    const filter = {
      projectDirectory: scope.directory,
      ...(options.dashboard ? { pooled: true } : {}),
      ...(scope.id ? { sessionID: scope.id } : {}),
      view: {
        filters: {
          persona: personaFilter,
          taskKind: taskKindFilter,
          period: { from: null, to: null },
        },
        basis: null,
        taskID: null,
      },
    }
    const [view, benchmark, catalog, points] = await Promise.all([
      streams.read(
        {
          scope: streamScope,
          source: "models.view",
          filter,
          operatorTarget: options.dashboard ? dashboardOperator : undefined,
          order: "key",
          window: 1,
        },
        onStreamChange,
      ),
      streams.read(
        {
          scope: streamScope,
          source: "models.benchmark",
          filter,
          operatorTarget: options.dashboard ? dashboardOperator : undefined,
          order: "chart",
          window: 100,
        },
        onStreamChange,
      ),
      streams.read(
        {
          scope: streamScope,
          source: "models.catalog",
          filter,
          operatorTarget: options.dashboard ? dashboardOperator : undefined,
          order: "rank",
          window: 25,
        },
        onStreamChange,
      ),
      streams.read(
        {
          scope: streamScope,
          source: "models.points",
          filter,
          operatorTarget: options.dashboard ? dashboardOperator : undefined,
          order: "chart",
          window: 100,
        },
        onStreamChange,
      ),
    ])
    onStreamChange(view, "models.view")
    onStreamChange(benchmark, "models.benchmark")
    onStreamChange(catalog, "models.catalog")
    onStreamChange(points, "models.points")
  }

  async function loadMoreCatalog() {
    const scope = target
    const total = Number(streamData.view?.entry_count || 0)
    if (!scope || catalogLoading || streamData.catalog.length >= total) return
    catalogLoading = true
    const version = streamRequest
    changed.Fire()
    try {
      const window = Math.min(total, catalogVisible + 25)
      const filter = {
        projectDirectory: scope.directory,
        ...(options.dashboard ? { pooled: true } : {}),
        ...(scope.id ? { sessionID: scope.id } : {}),
        view: {
          filters: {
            persona: personaFilter,
            taskKind: taskKindFilter,
            period: { from: null, to: null },
          },
          basis: null,
          taskID: null,
        },
      }
      const pageRequest = {
        scope,
        source: "models.catalog",
        filter,
        operatorTarget: options.dashboard ? dashboardOperator : undefined,
        order: "rank",
        window,
      }
      const page = await streams.read(pageRequest, (rows, source) => {
        if (version === streamRequest && catalogVisible === window)
          onModelStreamChange(rows, source)
      })
      if (scope !== target || version !== streamRequest) return
      if (page.length <= streamData.catalog.length) {
        streams.close(pageRequest)
        return
      }
      catalogVisible = window
      streams.closeWhere(
        (request) => request.source === "models.catalog" && request.window !== window,
      )
      onModelStreamChange(page, "models.catalog")
    } catch (cause) {
      error = String(cause instanceof Error ? cause.message : cause)
    } finally {
      catalogLoading = false
      changed.Fire()
    }
  }

  /** @param {any} item */
  function assignmentKey(item) {
    return item?.persona || item?.agentID || ""
  }

  /** @param {any} item */
  function selectAssignment(item) {
    if (assignmentKey(item) !== assignmentKey(selectedAssignment)) {
      assignmentScope = options.dashboard ? "shared" : "project"
      manualRouteOpen = false
      historyOpen = false
    }
    selectedAssignment = item
    assignmentError = ""
    const layer = item?.layers?.[assignmentScope]
    const route =
      layer?.route ||
      (item?.resolution?.status === "assigned" ? item.resolution.route : item?.model)
    assignmentDraft = route
      ? { providerID: route.providerID, id: route.id, variant: route.variant ?? null }
      : null
    assignmentOriginal = assignmentDraft ? { ...assignmentDraft } : null
    providerEditor.SetText(assignmentDraft?.providerID || "")
    modelEditor.SetText(assignmentDraft?.id || "")
    variantEditor.SetText(assignmentDraft?.variant || "")
    changed.Fire()
  }

  /** @param {any} route */
  function assignmentRouteText(route) {
    return route
      ? `${route.providerID}/${route.id}${route.variant ? " · " + route.variant : ""}`
      : "Uses the session model"
  }

  async function chooseAssignmentModel() {
    const scope = target
    if (!scope || !selectedAssignment) return
    const picked = await Menu.OpenAsync({
      anchorKey: "models-assignment-model",
      label: "Choose model",
      minWidth: 300,
      items: Models.List()
        .slice(0, 100)
        .map((candidate) => ({
          id: candidate.providerId + "\u0000" + candidate.modelId,
          title: candidate.name || candidate.modelId,
          detail: candidate.providerName || candidate.providerId,
        })),
    })
    if (!picked || scope !== target) return
    const [providerID, id] = picked.split("\u0000")
    if (!providerID || !id) return
    assignmentDraft = { providerID, id, variant: null }
    providerEditor.SetText(providerID)
    modelEditor.SetText(id)
    variantEditor.SetText("")
    changed.Fire()
  }

  /** @param {{providerID: string, id: string, variant?: string | null} | null} [routeOverride] */
  async function saveAssignment(routeOverride) {
    const scope = target
    const item = selectedAssignment
    if (routeOverride === undefined && manualRouteOpen) {
      routeOverride = {
        providerID: providerEditor.Text().trim(),
        id: modelEditor.Text().trim(),
        variant: variantEditor.Text().trim() || null,
      }
      assignmentDraft = routeOverride
    } else if (routeOverride === undefined) routeOverride = assignmentDraft
    if (
      !scope ||
      !item ||
      (options.dashboard && !dashboardSettingsOwner()) ||
      (assignmentScope === "task" && !data?.taskID)
    )
      return
    assignmentError = ""
    const route = routeOverride
      ? {
          providerID: routeOverride.providerID,
          id: routeOverride.id,
          ...(routeOverride.variant ? { variant: routeOverride.variant } : {}),
        }
      : null
    const layer = item.layers?.[assignmentScope]
    if (route && (!route.providerID || !route.id)) {
      assignmentError = "Enter both a provider ID and model ID."
      changed.Fire()
      return
    }
    if (
      route &&
      assignmentOriginal &&
      JSON.stringify(routeOverride) === JSON.stringify(assignmentOriginal)
    )
      return
    const owner = dashboardSettingsOwner()
    const result = await Server.RpcAsync(
      "lazers.models",
      "configure",
      {
        ...(options.dashboard ? { operator: owner } : { sessionID: scope.id }),
        target:
          assignmentScope === "task" && data?.taskID
            ? { scope: "task", taskID: data.taskID }
            : { scope: assignmentScope === "shared" ? "shared" : "project" },
        persona: item.persona || item.agentID,
        ...(item.subjectKind || item.agentID
          ? { subjectKind: item.subjectKind || "native-agent" }
          : {}),
        expectedRevision: layer?.revision ?? 0,
        route,
      },
      {
        server: scope.server,
        directory: options.dashboard ? owner?.directory || requestDirectory() : requestDirectory(),
        timeout: 12,
      },
    )
    if (!result.ok) {
      assignmentError = result.error || "The model route was not saved."
      changed.Fire()
      return
    }
    const write = result.json?.output
    if (write?.status === "conflict") {
      assignmentError =
        "This assignment changed elsewhere. Refresh the settings before saving again."
      changed.Fire()
      return
    }
    if (write?.status !== "updated") {
      assignmentError = "The server did not confirm the assignment update."
      changed.Fire()
      return
    }
    if (scope !== target || item !== selectedAssignment) return
    await read()
    if (scope !== target || item !== selectedAssignment) return
    const refreshed = Array.isArray(data?.personas)
      ? data.personas.find(
          (/** @type {any} */ entry) =>
            entry.persona === (item.persona || item.agentID) &&
            (item.agentID ? entry.subjectKind !== "persona" : entry.subjectKind !== "native-agent"),
        )
      : undefined
    if (refreshed)
      selectAssignment({
        ...refreshed,
        ...(item.agentID ? { ...item, ...refreshed, agentID: item.agentID } : {}),
      })
  }

  function revertAssignment() {
    assignmentDraft = assignmentOriginal ? { ...assignmentOriginal } : null
    providerEditor.SetText(assignmentDraft?.providerID || "")
    modelEditor.SetText(assignmentDraft?.id || "")
    variantEditor.SetText(assignmentDraft?.variant || "")
    changed.Fire()
  }

  async function chooseAssignmentScope() {
    const item = selectedAssignment
    if (!item) return
    const picked = await Menu.OpenAsync({
      anchorKey: "models-assignment-applies",
      label: "Assignment scope",
      items: options.dashboard
        ? [{ id: "shared", title: "All projects", checked: assignmentScope === "shared" }]
        : [
            { id: "shared", title: "All projects", checked: assignmentScope === "shared" },
            { id: "project", title: "This project", checked: assignmentScope === "project" },
            ...(data?.taskID
              ? [{ id: "task", title: "This task", checked: assignmentScope === "task" }]
              : []),
          ],
    })
    if (!picked || item !== selectedAssignment || !["shared", "project", "task"].includes(picked))
      return
    assignmentScope = picked
    const route = item.layers?.[assignmentScope]?.route
    assignmentDraft = route
      ? { providerID: route.providerID, id: route.id, variant: route.variant ?? null }
      : null
    assignmentOriginal = assignmentDraft ? { ...assignmentDraft } : null
    providerEditor.SetText(assignmentDraft?.providerID || "")
    modelEditor.SetText(assignmentDraft?.id || "")
    variantEditor.SetText(assignmentDraft?.variant || "")
    changed.Fire()
  }

  async function chooseAssignmentEffort() {
    const scope = target
    if (!scope || !selectedAssignment) return
    const route =
      assignmentDraft || selectedAssignment.resolution?.route || selectedAssignment.model
    if (!route) return
    const selected = selectedAssignment
    const variants = new Set()
    const candidateRequest = {
      scope,
      source: "models.candidates",
      filter: {
        projectDirectory: requestDirectory(),
        ...(scope.id ? { sessionID: scope.id } : {}),
        providerID: route.providerID,
        modelID: route.id,
        enabled: true,
      },
      ...(options.dashboard ? { operatorTarget: dashboardOperator } : {}),
      order: "catalog",
      window: 20,
    }
    const rows = await streams.read(candidateRequest, () => {})
    streams.close(candidateRequest)
    for (const row of rows) {
      if (row.variant) variants.add(row.variant)
    }
    if (route.variant) variants.add(route.variant)
    const items = [
      { id: "default", title: "Default", checked: !route.variant },
      ...[...variants].map((variant) => ({
        id: variant,
        title: variant,
        checked: variant === route.variant,
      })),
    ]
    const picked = await Menu.OpenAsync({
      anchorKey: "models-assignment-effort",
      label: "Effort",
      items,
    })
    if (
      picked === null ||
      picked === undefined ||
      scope !== target ||
      selected !== selectedAssignment
    )
      return
    assignmentDraft = {
      providerID: route.providerID,
      id: route.id,
      variant: picked === "default" ? null : picked,
    }
    providerEditor.SetText(route.providerID)
    modelEditor.SetText(route.id)
    variantEditor.SetText(assignmentDraft.variant || "")
    changed.Fire()
  }

  async function removeAssignment() {
    if (!selectedAssignment?.layers?.[assignmentScope]?.route) return
    await saveAssignment(null)
  }

  async function read() {
    const scope = target
    if (!scope) return
    void readModelStreams(scope).catch((cause) => {
      if (scope === target && !task.signal.aborted) {
        error = String(cause instanceof Error ? cause.message : cause)
        changed.Fire()
      }
    })
    const current = ++request
    loading = true
    error = ""
    settingsError = ""
    changed.Fire()
    const owner = dashboardSettingsOwner()
    if (options.dashboard && !owner) {
      data = { agents: [], personas: [] }
      loading = false
      changed.Fire()
      return
    }
    try {
      const result = await Server.RpcAsync(
        "lazers.models",
        "settings",
        options.dashboard ? { operator: owner } : { sessionID: scope.id },
        {
          server: scope.server,
          directory: options.dashboard
            ? owner?.directory || requestDirectory()
            : requestDirectory(),
          timeout: 12,
        },
      )
      if (!result.ok || !result.json || !("output" in result.json))
        throw new Error(result.error || "OpenCode could not load LAZERS agent assignments.")
      if (current !== request || task.signal.aborted || scope !== target) return
      data = result.json.output
    } catch (cause) {
      if (current === request && !task.signal.aborted)
        settingsError = String(cause instanceof Error ? cause.message : cause)
    } finally {
      if (current === request && !task.signal.aborted) {
        loading = false
        changed.Fire()
      }
    }
  }

  async function refreshBenchmarks() {
    const scope = target
    if (!scope) return
    const owner = dashboardSettingsOwner()
    if (options.dashboard && !owner) return
    try {
      const result = await Server.RpcAsync(
        "lazers.models",
        "refreshSources",
        options.dashboard ? { operator: owner, force: true } : { sessionID: scope.id, force: true },
        {
          server: scope.server,
          directory: options.dashboard
            ? owner?.directory || requestDirectory()
            : requestDirectory(),
          timeout: 60,
        },
      )
      if (!result.ok) throw new Error(result.error || "Benchmark refresh failed")
      if (scope === target) await read()
    } catch (cause) {
      if (scope === target) {
        error = String(cause instanceof Error ? cause.message : cause)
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
      streams.closeAll()
      target = next
      data = undefined
      comparisonData = undefined
      selectedComparison = undefined
      selectedAssignment = undefined
      void read()
    } else {
      void readModelStreams(target).catch(() => {})
    }
  }

  Sessions.RoutedChanged.Connect((session) => {
    if (options.dashboard) return
    if (
      !session ||
      session.id !== target?.id ||
      session.serverId !== target?.server ||
      session.directory !== target?.directory
    ) {
      target = undefined
      streamRequest++
      streams.closeAll()
      data = undefined
      comparisonData = undefined
      selectedComparison = undefined
      selectedAssignment = undefined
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
  function assignmentRow(item, indent = 0) {
    const route = routeText(item)
    const source =
      item?.resolution?.status === "assigned" ? item.resolution.provenance?.target?.scope : "none"
    return ui.row(
      {
        key: "persona-" + item.persona,
        w: "full",
        minW: 0,
        gap: 4,
        pl: 10 + indent,
        pr: 10,
        py: 6,
        align: "center",
        minH: metrics.assignmentRow,
        radius: metrics.assignmentRadius,
        role: "button",
        cursor: "pointer",
        selected: assignmentKey(selectedAssignment) === assignmentKey(item),
        onPress: () => selectAssignment(item),
      },
      [
        ui.icon("code", { size: 13, color: "icon-weak" }),
        ui.text(item.personaLabel || item.persona, {
          size: 12,
          weight: "semibold",
          w: 150,
          shrink: true,
          wrap: true,
        }),
        ui.text(route, {
          size: 11,
          color: "text-weak",
          grow: 1,
          minW: 0,
          shrink: true,
          wrap: true,
        }),
        ui.text(sourceLabel(source), { size: 10, color: "text-weak", noWrap: true }),
      ],
    )
  }

  function assignments() {
    const allSubjects = /** @type {any[]} */ (Array.isArray(data?.personas) ? data.personas : [])
    const personas = allSubjects.filter((entry) =>
      ["ui", "systems", "small-refactoring"].includes(entry.persona),
    )
    const agents = /** @type {any[]} */ (Array.isArray(data?.agents) ? data.agents : []).map(
      (agent) => ({
        ...(allSubjects.find(
          (entry) => entry.persona === agent.agentID && entry.subjectKind === "native-agent",
        ) || allSubjects.find((entry) => entry.persona === agent.agentID)),
        ...agent,
        agentID: agent.agentID,
      }),
    )
    return ui.col(
      {
        key: "models-assignments",
        w: "full",
        grow: 1,
        minH: 0,
        minW: 0,
        gap: 8,
      },
      [
        ui.col(
          {
            key: "models-assignment-list",
            grow: 1,
            minH: 0,
            minW: 0,
            gap: 8,
            scrollY: true,
            px: 16,
            pb: 12,
          },
          [
            ui.text("Agents", { key: "models-agent-heading", size: 11, color: "text-weak" }),
            ...agents.flatMap((agent) => [
              ui.row(
                {
                  key: "native-" + agent.agentID,
                  w: "full",
                  minW: 0,
                  gap: metrics.assignmentGap,
                  px: 10,
                  py: 6,
                  align: "center",
                  minH: metrics.assignmentRow,
                  radius: metrics.assignmentRadius,
                  role: "button",
                  cursor: "pointer",
                  selected: assignmentKey(selectedAssignment) === assignmentKey(agent),
                  onPress: () => selectAssignment(agent),
                },
                [
                  ui.icon(
                    agent.agentID === "architect"
                      ? "brain"
                      : agent.agentID === "auditor"
                        ? "review"
                        : "code",
                    { size: 13, color: "icon-weak" },
                  ),
                  ui.text(agent.label || agent.agentID, {
                    size: 12,
                    weight: "semibold",
                    w: 150,
                    shrink: true,
                    wrap: true,
                  }),
                  ui.text(displayRoute(agent.model), {
                    size: 11,
                    color: "text-weak",
                    grow: 1,
                    minW: 0,
                    shrink: true,
                    wrap: true,
                  }),
                  ui.text(sourceLabel(agent.source), {
                    size: 10,
                    color: "text-weak",
                    noWrap: true,
                  }),
                ],
              ),
              ...(agent.agentID === "implementor"
                ? [
                    ui.text("Implementor personas", {
                      key: "models-persona-heading",
                      size: 11,
                      color: "text-weak",
                      pt: 6,
                    }),
                    ...personas.map((persona) =>
                      assignmentRow(persona, metrics.assignmentPersonaIndent),
                    ),
                  ]
                : []),
            ]),
            personas.length === 0 && agents.length === 0
              ? ui.text("No saved routes are available for this session.", {
                  size: 12,
                  color: "text-weak",
                  wrap: true,
                })
              : null,
            ui.text("Select a route to edit it. Running workers keep their current model.", {
              key: "models-assignment-note",
              size: 11,
              color: "text-weak",
              wrap: true,
              pt: 8,
            }),
          ],
        ),
        ui.col(
          { key: "models-assignment-editor", maxH: 390, minH: 0, scrollY: true, px: 16, pb: 12 },
          [assignmentInspector()],
        ),
      ],
    )
  }

  /** @param {any} item @param {(value: unknown) => string} money @param {(value: unknown) => string} integer */
  function selectedComparisonView(item, money, integer) {
    const configuration = item.configuration || item
    const route = configuration.route
    const efficiency = item.efficiency || {}
    const price = configuration.currentPrice || item.price
    const priceLine = price?.source
      ? `${price.source}${price.freshness === "stale" ? " · out of date" : ""}`
      : ""
    const facts = item.benchmark
      ? [
          item.price?.blended == null ? null : `${money(item.price.blended)} / 1M tokens`,
          item.benchmark.codingIndex == null
            ? null
            : `${item.benchmark.scoreName || "Coding index"} ${integer(item.benchmark.codingIndex)}`,
          item.observed ? "Observed in your runs" : "Public baseline",
        ]
          .filter(Boolean)
          .join(" · ")
      : item.projected
        ? [
            item.projected.kind === "none"
              ? "Projection unavailable"
              : "Projected " +
                money(item.projected.low) +
                (item.projected.high === item.projected.low
                  ? ""
                  : "–" + money(item.projected.high)) +
                " / accepted task",
            item.score == null
              ? null
              : `${item.scoreName || "Coding index"} ${integer(item.score)}`,
            item.observed?.accepted == null ? null : `${integer(item.observed.accepted)} accepted`,
          ]
            .filter(Boolean)
            .join(" · ")
        : [
            efficiency.tokensPerAcceptedTask == null
              ? null
              : `${integer(efficiency.tokensPerAcceptedTask)} tokens / accepted task`,
            efficiency.currentMarketUSDPerAcceptedTask == null
              ? null
              : `${money(efficiency.currentMarketUSDPerAcceptedTask)} / accepted task`,
            item.cohort?.acceptedTaskCount == null && item.acceptedTaskCount == null
              ? null
              : `${integer(item.cohort?.acceptedTaskCount ?? item.acceptedTaskCount)} accepted`,
          ]
            .filter(Boolean)
            .join(" · ")
    return ui.col({ key: "models-inspector", gap: 4, pt: 8, pb: 4 }, [
      ui.row({ key: "models-inspector-heading", w: "full", gap: 8, align: "center" }, [
        ui.col({ grow: 1, minW: 0, gap: 1 }, [
          ui.text(configuration.label || item.label || "Selected model", {
            size: 13,
            weight: "semibold",
            shrink: true,
            wrap: true,
          }),
          ui.text(
            route
              ? `${route.providerID}/${route.modelID}${route.variant ? " · " + route.variant : ""}`
              : "Exact route unavailable",
            { size: 11, color: "text-weak", shrink: true, wrap: true },
          ),
        ]),
        priceLine ? ui.text(priceLine, { size: 10, color: "text-weak", noWrap: true }) : null,
      ]),
      ui.text(facts || "No measured evidence for this configuration.", {
        size: 11,
        color: "text-weak",
        wrap: true,
      }),
      ui.text("Select Assignments to change a worker route. Comparison evidence is read-only.", {
        size: 10,
        color: "text-weak",
        wrap: true,
      }),
    ])
  }

  function assignmentInspector() {
    const item = selectedAssignment
    if (!item) return null
    const isNative = Boolean(item.agentID)
    const draft = manualRouteOpen
      ? {
          providerID: providerEditor.Text().trim(),
          id: modelEditor.Text().trim(),
          variant: variantEditor.Text().trim() || null,
        }
      : assignmentDraft
    const dirty = JSON.stringify(draft) !== JSON.stringify(assignmentOriginal)
    const scopeLabel =
      assignmentScope === "shared"
        ? "All projects"
        : assignmentScope === "task"
          ? "This task"
          : "This project"
    const inherited = item.resolution?.route || item.model
    const effective = assignmentDraft || inherited
    const effort = effective?.variant || "Default"
    return ui.col(
      {
        key: "models-assignment-inspector",
        gap: metrics.editorGap,
        pt: 12,
        pb: 8,
        border: "border-base",
        borderWidth: 1,
        radius: metrics.assignmentRadius,
        px: 12,
        py: 10,
      },
      [
        ui.row({ key: "models-assignment-inspector-title", w: "full", gap: 8, align: "center" }, [
          ui.text(item.personaLabel || item.label || item.agentID, {
            size: metrics.assignmentTitle,
            weight: "semibold",
            grow: 1,
            shrink: true,
            wrap: true,
          }),
          dirty ? ui.text("Edited", { size: 10, color: "status-warning" }) : null,
        ]),
        ui.row({ key: "models-assignment-model", w: "full", gap: 8, align: "center" }, [
          ui.text("Model", { size: 12, color: "text-weak", w: 96 }),
          ui.button({
            text:
              assignmentRouteText(effective) +
              (!assignmentDraft && inherited ? " · inherited" : ""),
            variant: "outline",
            size: "small",
            grow: 1,
            onPress: () => void chooseAssignmentModel(),
          }),
        ]),
        ui.row({ key: "models-assignment-effort", w: "full", gap: 8, align: "center" }, [
          ui.text("Effort", { size: 12, color: "text-weak", w: 96 }),
          ui.button({
            text: effort,
            variant: "outline",
            size: "small",
            onPress: () => void chooseAssignmentEffort(),
          }),
        ]),
        ui.row({ key: "models-assignment-applies", w: "full", gap: 8, align: "center" }, [
          ui.text("Applies to", { size: 12, color: "text-weak", w: 96 }),
          ui.button({
            text: scopeLabel,
            variant: "outline",
            size: "small",
            onPress: () => void chooseAssignmentScope(),
          }),
        ]),
        ui.button({
          key: "models-assignment-manual-toggle",
          text: manualRouteOpen ? "Hide model ID" : "Use model ID",
          variant: "ghost",
          size: "small",
          onPress: () => {
            manualRouteOpen = !manualRouteOpen
            changed.Fire()
          },
        }),
        manualRouteOpen
          ? ui.col({ key: "models-assignment-manual", gap: metrics.editorFieldGap }, [
              ui.field({
                key: "models-assignment-provider",
                label: "Provider ID",
                editor: providerEditor,
                placeholder: "openai",
              }),
              ui.field({
                key: "models-assignment-model-id",
                label: "Model ID",
                editor: modelEditor,
                placeholder: "model-id",
              }),
              ui.field({
                key: "models-assignment-variant",
                label: "Variant / effort",
                editor: variantEditor,
                placeholder: "Default",
              }),
            ])
          : null,
        ui.row({ key: "models-assignment-actions", w: "full", gap: 6, justify: "end" }, [
          item.layers?.[assignmentScope]?.route
            ? ui.button({
                text: "Remove override",
                variant: "ghost",
                size: "small",
                onPress: () => void removeAssignment(),
              })
            : null,
          ui.button({
            text: "Revert",
            variant: "ghost-muted",
            size: "small",
            disabled: !dirty,
            onPress: revertAssignment,
          }),
          ui.button({
            text: "Save",
            variant: "contrast",
            size: "small",
            disabled: !dirty,
            onPress: () => void saveAssignment(),
          }),
        ]),
        ui.text(
          isNative
            ? `New sessions of this agent use the ${scopeLabel.toLowerCase()} route.`
            : `New workers use this route at ${scopeLabel}. Running workers keep theirs.`,
          { size: 10, color: "text-weak", wrap: true },
        ),
        assignmentError
          ? ui.text(assignmentError, { size: 11, color: "status-danger", wrap: true })
          : null,
        ui.col({ key: "models-assignment-history", gap: 3, pt: 4 }, [
          ui.button({
            text: "History",
            variant: "ghost",
            size: "small",
            onPress: () => {
              historyOpen = !historyOpen
              changed.Fire()
            },
          }),
          ...(historyOpen
            ? ["shared", "project", "task"].map((scope) => {
                const layer = item.layers?.[scope]
                const route = layer?.route
                return ui.text(
                  `${scope === "shared" ? "All projects" : scope === "project" ? "This project" : "This task"}: ${route ? assignmentRouteText(route) : layer ? "Removed" : "Not set"}${layer?.revision ? ` · revision ${layer.revision}` : ""}`,
                  { key: "history-" + scope, size: 11, color: "text-weak", wrap: true },
                )
              })
            : []),
        ]),
      ],
    )
  }

  function compare() {
    const sources = Array.isArray(streamData.view?.sources) ? streamData.view.sources : []
    const overview = comparisonData?.overview
    const rows = /** @type {any[]} */ (
      Array.isArray(comparisonData?.rows?.rows) ? comparisonData.rows.rows : []
    )
    const observedPoints = /** @type {any[]} */ (
      Array.isArray(overview?.graph?.points) ? overview.graph.points : []
    )
    const benchmarkPoints = /** @type {any[]} */ (
      Array.isArray(comparisonData?.benchmark?.points) ? comparisonData.benchmark.points : []
    )
    const projectedPoints = /** @type {any[]} */ (
      Array.isArray(comparisonData?.projected) ? comparisonData.projected : []
    )

    if (compareMode === "projected" && projectedRanking) return projectedRankingView()

    const points =
      compareMode === "benchmark"
        ? benchmarkPoints.map((point) => ({
            ...point,
            configurationID: point.id,
            xValue: point.price?.blended,
            yValue: point.benchmark?.codingIndex,
            acceptedTaskCount: point.observed ? 1 : 0,
          }))
        : compareMode === "projected"
          ? projectedPoints.map((point) => ({
              ...point,
              configurationID: point.id,
              xValue: point.x,
              yValue: point.y,
            }))
          : observedPoints.map((point) => ({
              ...point,
              xValue: point.tokensPerAcceptedTask,
              yValue:
                point.cost?.kind === "range"
                  ? (point.cost.low + point.cost.high) / 2
                  : point.cost?.kind === "value"
                    ? point.cost.low
                    : point.currentMarketUSDPerAcceptedTask,
            }))
    /** @param {unknown} value */
    const money = (value) =>
      value == null ? "" : "$" + Number(Number(value).toPrecision(4)).toString()
    /** @param {unknown} value */
    const integer = (value) => (value == null ? "" : Number(value).toLocaleString())
    const chartWidth = Math.max(220, panelWidth - 32)
    const chartRows = points
      .slice(0, 50)
      .filter(
        (/** @type {any} */ point) =>
          typeof point.xValue === "number" &&
          typeof point.yValue === "number" &&
          Number.isFinite(point.xValue) &&
          Number.isFinite(point.yValue),
      )
    const frontierPoints =
      compareMode === "benchmark"
        ? paretoFrontier(benchmarkPoints, [
            (/** @type {any} */ point) => point.price?.blended ?? null,
            (/** @type {any} */ point) =>
              point.benchmark?.codingIndex == null ? null : -point.benchmark.codingIndex,
          ])
        : compareMode === "projected"
          ? projectedPoints.filter((point) => point.frontier)
          : []
    const benchmarkFrontier = new Set(frontierPoints.map((/** @type {any} */ point) => point.id))
    const chartLayout = chartRows.length
      ? layoutChart({
          width: chartWidth,
          points: chartRows.map((/** @type {any} */ point) => ({
            id: point.configurationID,
            x: Number(point.xValue),
            y: Number(point.yValue),
            label: point.label,
            frontier:
              compareMode === "benchmark"
                ? benchmarkFrontier.has(point.id)
                : Boolean(point.frontier),
            ...(compareMode === "observed" && point.cost?.kind === "range"
              ? { range: { axis: "y", low: point.cost.low, high: point.cost.high } }
              : {}),
            ...(compareMode === "projected" &&
            point.observed?.cost?.kind !== "none" &&
            Number.isFinite(point.observed?.cost?.low) &&
            Number.isFinite(point.observed?.cost?.high)
              ? {
                  observed: {
                    value: (point.observed.cost.low + point.observed.cost.high) / 2,
                    low: point.observed.cost.low,
                    high: point.observed.cost.high,
                  },
                }
              : {}),
          })),
          selectedID: selectedComparison?.configurationID || selectedComparison?.id || null,
          xScale: "auto-log",
          formatX:
            compareMode === "benchmark" || compareMode === "projected"
              ? formatAxisMoney
              : formatAxisTokens,
          formatY:
            compareMode !== "observed"
              ? (/** @type {number} */ value) => String(Math.round(value))
              : formatAxisMoney,
        })
      : null

    /**
     * Draw the grid, frontier and marks in one coordinate space. Native controls above
     * the canvas retain keyboard focus and selection without shifting the visible marks.
     * @param {any} layout
     */
    function chartVectors(layout) {
      if (!layout) return []
      /** @type {CanvasOp[]} */
      const shapes = []
      /** @param {import("@opencode/ui").Color} token @param {number} opacity */
      const tint = (token, opacity) => {
        const resolved = Theme.Resolve(token)
        const alpha = Math.round(parseInt(resolved.slice(7, 9) || "ff", 16) * opacity)
        return /** @type {import("@opencode/ui").Color} */ (
          resolved.slice(0, 7) + alpha.toString(16).padStart(2, "0")
        )
      }
      const grid = tint("border-base", 0.45)
      const plotWidth = layout.plot.right - layout.plot.left
      const plotHeight = layout.plot.bottom - layout.plot.top
      for (const tick of layout.xScale.ticks) {
        const x = layout.plot.left + tick.position * plotWidth
        shapes.push({
          kind: "line",
          from: [x, layout.plot.top],
          to: [x, layout.plot.bottom],
          color: grid,
          width: 1,
        })
      }
      for (const tick of layout.yScale.ticks) {
        const y = layout.plot.bottom - tick.position * plotHeight
        shapes.push({
          kind: "line",
          from: [layout.plot.left, y],
          to: [layout.plot.right, y],
          color: grid,
          width: 1,
        })
      }
      if (layout.frontierPath) {
        shapes.push({
          kind: "path",
          d: layout.frontierPath,
          stroke: tint("text-interactive", 0.75),
          strokeWidth: 1.5,
          cap: "round",
          join: "round",
        })
      }
      const selectedID = selectedComparison?.configurationID || selectedComparison?.id
      for (const point of layout.points) {
        for (const whisker of [point.whisker, point.ring?.whisker]) {
          if (whisker)
            shapes.push({
              kind: "line",
              from: [whisker.x1, whisker.y1],
              to: [whisker.x2, whisker.y2],
              color: "text-weak",
              width: 1.5,
            })
        }
        if (point.ring)
          shapes.push({
            kind: "circle",
            center: [point.ring.cx, point.ring.cy],
            radius: 5,
            fill: "bg-base",
            stroke: "text-base",
            strokeWidth: 1.5,
          })
        const selected = point.id === selectedID
        const center = [point.cx, point.cy]
        if (selected) {
          shapes.push({ kind: "circle", center, radius: 12, fill: tint("text-interactive", 0.16) })
        }
        shapes.push({
          kind: "circle",
          center,
          radius: selected ? 5.5 : 4.5,
          fill: point.frontier ? "text-interactive" : "bg-base",
          stroke: selected ? "text-strong" : point.frontier ? "text-interactive" : "text-base",
          strokeWidth: selected ? 2 : 1.5,
        })
      }
      return shapes
    }

    const vectorShapes = chartVectors(chartLayout)
    return ui.col(
      {
        key: "models-compare",
        w: "full",
        grow: 1,
        minH: 0,
        minW: 0,
        gap: 10,
        scrollY: true,
        px: 12,
        pb: 16,
      },
      [
        ui.col({ key: "models-chart", gap: 4 }, [
          ui.row({ key: "models-chart-heading", w: "full", gap: 8, align: "center" }, [
            ui.text(
              compareMode === "benchmark" && benchmarkPoints.length
                ? "Benchmark · " + (benchmarkPoints[0]?.benchmark?.scoreName || "Coding index")
                : compareMode === "projected"
                  ? "Projected model catalog"
                  : compareMode === "benchmark"
                    ? "Benchmark"
                    : "Your runs",
              { size: 12, color: "text-weak", grow: 1 },
            ),
            compareMode === "projected"
              ? ui.button({
                  key: "projected-rank-view",
                  text: "Cost ranking",
                  size: "small",
                  variant: "ghost",
                  onPress: () => {
                    projectedRanking = true
                    changed.Fire()
                  },
                })
              : null,
            ui.text(
              compareMode === "benchmark" || compareMode === "projected"
                ? "price × score"
                : "tokens × cost",
              { size: 10, color: "text-weak", noWrap: true },
            ),
          ]),
          ui.col(
            {
              key: "models-scatter",
              w: chartLayout?.width || chartWidth,
              h: chartLayout?.height || 220,
              minW: 0,
              border: "border-base",
              radius: 4,
            },
            [
              vectorShapes.length
                ? ui.canvas({
                    key: "models-chart-vectors",
                    pin: { left: 0, top: 0 },
                    w: "full",
                    h: "full",
                    viewBox: [chartLayout?.width || chartWidth, chartLayout?.height || 220],
                    shapes: vectorShapes,
                  })
                : null,
              ...(chartLayout
                ? chartLayout.points.flatMap((/** @type {any} */ plotPoint) => {
                    const point =
                      points.find((entry) => entry.configurationID === plotPoint.id) || plotPoint
                    const evidence =
                      compareMode === "benchmark" && benchmarkPoints.length
                        ? [
                            point.price?.blended == null
                              ? null
                              : `${money(point.price.blended)} / 1M tokens`,
                            point.benchmark?.codingIndex == null
                              ? null
                              : `score ${integer(point.benchmark.codingIndex)}`,
                          ]
                        : compareMode === "projected"
                          ? [
                              point.xValue == null
                                ? null
                                : `${money(point.xValue)} / accepted task`,
                              point.yValue == null ? null : `score ${integer(point.yValue)}`,
                            ]
                          : [
                              point.tokensPerAcceptedTask == null
                                ? null
                                : `${integer(point.tokensPerAcceptedTask)} tokens / accepted task`,
                              point.currentMarketUSDPerAcceptedTask == null
                                ? null
                                : `${money(point.currentMarketUSDPerAcceptedTask)} / accepted task`,
                            ]
                    const evidenceText = evidence.filter(Boolean).join(" · ")
                    const selected =
                      selectedComparison?.configurationID === point.configurationID ||
                      selectedComparison?.id === point.configurationID
                    const marker = ui.col(
                      {
                        key: "point-" + plotPoint.id,
                        w: 14,
                        h: 14,
                        pin: { left: plotPoint.cx - 7, top: plotPoint.cy - 7 },
                        role: "button",
                        label: `${plotPoint.label}. ${evidenceText}`,
                        help: `${plotPoint.label} · ${evidenceText}`,
                        cursor: "pointer",
                        selected,
                        focusable: true,
                        onPress: () => {
                          selectedComparison =
                            rows.find(
                              (/** @type {any} */ row) =>
                                row.configuration?.configurationID === point.configurationID,
                            ) || point
                          changed.Fire()
                        },
                      },
                      [],
                    )
                    if (!plotPoint.place) return [marker]
                    const labelWidth = Math.min(
                      chartWidth - 4,
                      Math.max(32, plotPoint.label.length * 7 + 4),
                    )
                    const labelLeft =
                      plotPoint.place.anchor === "start"
                        ? plotPoint.place.x
                        : plotPoint.place.anchor === "end"
                          ? plotPoint.place.x - labelWidth
                          : plotPoint.place.x - labelWidth / 2
                    return [
                      marker,
                      ui.text(plotPoint.label, {
                        key: "point-label-" + plotPoint.id,
                        w: labelWidth,
                        size: metrics.chartLabel,
                        color: selected ? "text-strong" : "text-weak",
                        textAlign:
                          plotPoint.place.anchor === "start"
                            ? "start"
                            : plotPoint.place.anchor === "end"
                              ? "end"
                              : "center",
                        pin: {
                          left: Math.max(0, Math.min(chartWidth - labelWidth, labelLeft)),
                          top: Math.max(0, plotPoint.place.y - metrics.chartLabel),
                        },
                        noWrap: true,
                      }),
                    ]
                  })
                : []),
              ...(chartLayout
                ? chartLayout.xScale.ticks.map((tick) => {
                    const x =
                      chartLayout.plot.left +
                      tick.position * (chartLayout.plot.right - chartLayout.plot.left)
                    return ui.text(tick.label, {
                      key: "x-tick-" + tick.value,
                      w: 48,
                      size: metrics.chartTick,
                      color: "text-weak",
                      textAlign: "center",
                      pin: {
                        left: Math.max(0, Math.min(chartWidth - 48, x - 24)),
                        top: chartLayout.plot.bottom + 8,
                      },
                      noWrap: true,
                    })
                  })
                : []),
              ...(chartLayout
                ? chartLayout.yScale.ticks.map((tick) => {
                    const y =
                      chartLayout.plot.bottom -
                      tick.position * (chartLayout.plot.bottom - chartLayout.plot.top)
                    return ui.text(tick.label, {
                      key: "y-tick-" + tick.value,
                      w: chartLayout.plot.left - 8,
                      size: metrics.chartTick,
                      color: "text-weak",
                      textAlign: "end",
                      pin: { left: 0, top: Math.max(0, y - 6) },
                      noWrap: true,
                    })
                  })
                : []),
            ],
          ),
          ui.row(
            {
              key: "models-chart-axes",
              w: "full",
              gap: 8,
              align: "center",
              justify: "between",
              wrap: true,
            },
            [
              ui.text(
                compareMode === "benchmark"
                  ? "List price per 1M tokens"
                  : compareMode === "projected"
                    ? "Projected cost per accepted task"
                    : "Tokens per accepted task",
                { size: metrics.chartTitle, color: "text-weak" },
              ),
              ui.row({ gap: 5, align: "center" }, [
                ui.col({ w: 18, h: 1, fill: "text-interactive" }),
                ui.text("Best trade-off", { size: metrics.chartTick, color: "text-weak" }),
              ]),
            ],
          ),
          points.length === 0
            ? ui.text(
                compareMode === "benchmark"
                  ? "No benchmark baseline is available in the saved evidence yet."
                  : "No accepted model observations are available for this filter.",
                {
                  size: 12,
                  color: "text-weak",
                  wrap: true,
                },
              )
            : null,
        ]),
        ui.col({ key: "models-table", gap: 3 }, [
          ui.row({ key: "models-table-heading", w: "full", gap: 8, align: "center" }, [
            ui.text(
              compareMode === "projected"
                ? "Projected models"
                : compareMode === "benchmark"
                  ? "Public benchmark points"
                  : "Measured configurations",
              { size: 12, color: "text-weak", grow: 1 },
            ),
            ui.text("accepted", { size: 10, color: "text-weak" }),
          ]),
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
            const selected =
              selectedComparison?.configurationID === row.configuration.configurationID
            return ui.col(
              {
                key: "row-" + row.configuration.configurationID,
                gap: 2,
                px: 8,
                py: 5,
                fill: selected ? "surface-1" : undefined,
                radius: selected ? 5 : undefined,
                role: "button",
                cursor: "pointer",
                selected,
                onPress: () => {
                  selectedComparison = row
                  changed.Fire()
                },
              },
              [
                ui.row({ w: "full", minW: 0, gap: 8 }, [
                  ui.text(row.configuration.label, {
                    size: 12,
                    weight: selected ? "semibold" : "regular",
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
        ui.row(
          {
            key: "models-all-models-toggle",
            w: "full",
            gap: 8,
            px: 8,
            py: 7,
            align: "center",
            role: "button",
            cursor: "pointer",
            onPress: () => {
              if (!catalogOpen) {
                catalogOpen = true
                changed.Fire()
              } else if (streamData.catalog.length < Number(streamData.view?.entry_count || 0)) {
                void loadMoreCatalog()
              } else {
                catalogOpen = false
                changed.Fire()
              }
            },
          },
          [
            ui.text(
              !catalogOpen
                ? "All models"
                : catalogLoading
                  ? "Loading models…"
                  : streamData.catalog.length < Number(streamData.view?.entry_count || 0)
                    ? "Show more models"
                    : "Hide all models",
              {
                size: 12,
                weight: "semibold",
                grow: 1,
              },
            ),
            ui.text(
              String(
                streamData.view?.entry_count ||
                  streamData.catalog.length ||
                  comparisonData?.catalog?.length ||
                  0,
              ),
              { size: 11, color: "text-weak" },
            ),
          ],
        ),
        catalogOpen
          ? ui.col(
              { key: "models-all-models", gap: 2, px: 8 },
              streamData.catalog.slice(0, catalogVisible).map((row) =>
                ui.row({ key: "catalog-" + row.entry_key, w: "full", gap: 8, py: 3 }, [
                  ui.text(row.label || row.entry_key, {
                    size: 11,
                    grow: 1,
                    shrink: true,
                    wrap: true,
                  }),
                  row.cost_per_task == null
                    ? null
                    : ui.text(money(row.cost_per_task), { size: 11, color: "text-weak" }),
                ]),
              ),
            )
          : null,
        selectedComparison
          ? selectedComparisonView(selectedComparison, money, integer)
          : ui.text("Select a run to inspect its route and evidence.", {
              key: "models-selection-hint",
              size: 11,
              color: "text-weak",
              wrap: true,
              py: 6,
            }),
        ui.col({ key: "models-price-sources", gap: 6 }, [
          ui.text("Price sources", { size: 12, color: "text-weak" }),
          ...sources.map((/** @type {any} */ source) => {
            const name = source.source || source.kind || "Price source"
            const value =
              source.retrievedAt || source.updatedAt || source.state || source.status || "Saved"
            return ui.row(
              {
                key: "price-" + name,
                w: "full",
                gap: 8,
                px: 8,
                py: 5,
              },
              [
                ui.text(name, { size: 12, grow: 1, shrink: true }),
                ui.text(String(value), { size: 12, color: "text-weak" }),
              ],
            )
          }),
        ]),
      ],
    )
  }

  function projectedRankingView() {
    const entries = streamData.catalog.map((row) => row.detail).filter(Boolean)
    const isFree = (/** @type {any} */ entry) =>
      entry.price?.input === 0 && entry.price?.output === 0
    const costPosition = (/** @type {any} */ cost) =>
      cost?.kind !== "none" && Number.isFinite(cost?.low) && Number.isFinite(cost?.high)
        ? (cost.low + cost.high) / 2
        : null
    const rows = entries
      .flatMap((entry) => {
        const value = costPosition(entry.projected)
        if (value === null || isFree(entry)) return []
        const observed = entry.observed?.cost
        const observedValue = costPosition(observed)
        return [
          {
            id: entry.id,
            label: entry.label,
            value,
            score: entry.score,
            ...(observedValue === null
              ? {}
              : { observed: { value: observedValue, low: observed.low, high: observed.high } }),
          },
        ]
      })
      .toSorted((a, b) => a.value - b.value || a.label.localeCompare(b.label))
    const byID = new Map(entries.map((entry) => [entry.id, entry]))
    const freeEntries = entries.filter(isFree)
    /** @param {unknown} value */
    const money = (value) => "$" + Number(Number(value).toPrecision(4)).toString()
    const layout = layoutRanking({
      width: Math.max(240, panelWidth - 32),
      rows,
      formatValue: money,
      showScore: panelWidth >= 440 && rows.some((row) => row.score != null),
    })
    const selectedID = selectedComparison?.id || selectedComparison?.configurationID
    /** @type {CanvasOp[]} */
    const shapes = []
    for (const tick of layout.xScale.ticks) {
      const x = layout.plotLeft + tick.position * (layout.plotRight - layout.plotLeft)
      shapes.push({
        kind: "line",
        from: [x, 0],
        to: [x, layout.height],
        color: "border-base",
        width: 1,
      })
    }
    for (const row of layout.rows) {
      shapes.push({
        kind: "line",
        from: [layout.plotLeft, row.cy],
        to: [row.cx, row.cy],
        color: "text-interactive",
        width: 1.5,
      })
      if (row.ring) {
        shapes.push(
          {
            kind: "line",
            from: [row.ring.low, row.cy],
            to: [row.ring.high, row.cy],
            color: "text-weak",
            width: 1.5,
          },
          {
            kind: "circle",
            center: [row.ring.cx, row.cy],
            radius: 5,
            fill: "bg-base",
            stroke: "text-base",
            strokeWidth: 1.5,
          },
        )
      }
      const selected = row.id === selectedID
      shapes.push({
        kind: "circle",
        center: [row.cx, row.cy],
        radius: selected ? 5.5 : 4.5,
        fill: "text-interactive",
        stroke: selected ? "text-strong" : "text-interactive",
        strokeWidth: selected ? 2 : 1,
      })
    }
    return ui.col(
      {
        key: "models-projected-ranking",
        w: "full",
        grow: 1,
        minH: 0,
        minW: 0,
        gap: 8,
        scrollY: true,
        px: 12,
        pb: 16,
      },
      [
        ui.row({ w: "full", align: "center", gap: 8 }, [
          ui.text("Projected cost per accepted task", { size: 12, color: "text-weak", grow: 1 }),
          ui.button({
            key: "projected-score-view",
            text: "Cost × score",
            size: "small",
            variant: "ghost",
            onPress: () => {
              projectedRanking = false
              changed.Fire()
            },
          }),
        ]),
        ui.text(
          "List prices × median accepted-task tokens" +
            (layout.xScale.kind === "log" ? " · log scale" : ""),
          { size: 11, color: "text-weak", wrap: true },
        ),
        rows.length
          ? ui.col(
              { key: "rank-axis", h: 20, w: layout.width },
              layout.xScale.ticks.map((tick, index) =>
                ui.text(tick.label, {
                  key: "rank-tick-" + index,
                  size: 11,
                  color: "text-weak",
                  noWrap: true,
                  textAlign: "center",
                  w: 60,
                  pin: {
                    left: Math.min(
                      layout.width - 60,
                      Math.max(
                        0,
                        layout.plotLeft + tick.position * (layout.plotRight - layout.plotLeft) - 30,
                      ),
                    ),
                    top: 3,
                  },
                }),
              ),
            )
          : null,
        rows.length
          ? ui.col(
              {
                key: "rank-scroll",
                w: "full",
                h: Math.min(layout.height, RANK_VISIBLE_ROWS * RANK_ROW_HEIGHT),
                minW: 0,
                scrollY: true,
              },
              [
                ui.col({ key: "rank-chart", w: layout.width, h: layout.height }, [
                  ui.canvas({
                    key: "rank-vectors",
                    pin: { left: 0, top: 0 },
                    w: layout.width,
                    h: layout.height,
                    viewBox: [layout.width, layout.height],
                    shapes,
                  }),
                  ...layout.rows.map(
                    (/** @type {import("../../src/models/chart-layout").PlacedRankRow} */ row) => {
                      const entry = byID.get(row.id)
                      const selected = selectedID === row.id
                      const valueWidth = 84
                      const valueLeft = Math.max(
                        layout.plotLeft,
                        Math.min(
                          layout.width - layout.scoreWidth - valueWidth,
                          row.valueInside ? row.cx - valueWidth - 8 : row.cx + 8,
                        ),
                      )
                      return ui.col(
                        {
                          key: "projected-rank-" + row.id,
                          w: layout.width,
                          h: RANK_ROW_HEIGHT,
                          pin: { left: 0, top: row.cy - RANK_ROW_HEIGHT / 2 },
                          role: "button",
                          focusable: true,
                          selected,
                          cursor: "pointer",
                          label: row.label + " · " + row.valueText,
                          help: row.label + " · " + row.valueText,
                          onPress: () => {
                            selectedComparison = entry
                            changed.Fire()
                          },
                        },
                        [
                          ui.text(row.text, {
                            w: layout.labelWidth - 4,
                            pin: { left: 0, top: 5 },
                            size: 11,
                            noWrap: true,
                            truncate: true,
                            color: selected ? "text-strong" : "text-base",
                          }),
                          ui.text(row.valueText, {
                            w: valueWidth,
                            pin: { left: valueLeft, top: 5 },
                            size: 11,
                            noWrap: true,
                            truncate: true,
                            color: "text-weak",
                            textAlign: row.valueInside ? "end" : "start",
                          }),
                          layout.scoreWidth && row.score != null
                            ? ui.text("score " + row.score, {
                                w: layout.scoreWidth,
                                pin: { right: 0, top: 5 },
                                size: 11,
                                color: "text-weak",
                                textAlign: "end",
                                noWrap: true,
                              })
                            : null,
                        ],
                      )
                    },
                  ),
                ]),
              ],
            )
          : ui.text("No model has a priced projection for this profile yet.", {
              size: 12,
              color: "text-weak",
              wrap: true,
            }),
        selectedComparison
          ? selectedComparisonView(selectedComparison, money, (value) =>
              Number(value).toLocaleString(),
            )
          : ui.text("Select a model to inspect its route and evidence.", {
              size: 11,
              color: "text-weak",
              wrap: true,
            }),
        freeEntries.length
          ? ui.collapsible(
              {
                key: "free-models",
                title: "Free",
                badge: String(freeEntries.length),
                open: freeModelsOpen,
                ghost: true,
                onToggle: (event) => {
                  freeModelsOpen = event.open === true
                  changed.Fire()
                },
              },
              freeEntries.map((entry) =>
                ui.row(
                  {
                    key: "free-" + entry.id,
                    w: "full",
                    gap: 8,
                    px: 8,
                    py: 6,
                    role: "button",
                    focusable: true,
                    cursor: "pointer",
                    label: entry.label + " · Free",
                    onPress: () => {
                      selectedComparison = entry
                      changed.Fire()
                    },
                  },
                  [
                    ui.text(entry.label, {
                      size: 12,
                      grow: 1,
                      minW: 0,
                      truncate: true,
                      noWrap: true,
                    }),
                    ui.text("Free", { size: 11, color: "text-weak" }),
                  ],
                ),
              ),
            )
          : null,
        streamData.catalog.length < Number(streamData.view?.entry_count || 0)
          ? ui.button({
              key: "projected-more",
              text: catalogLoading ? "Loading…" : "Load more models",
              disabled: catalogLoading,
              variant: "outline",
              onPress: () => void loadMoreCatalog(),
            })
          : null,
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

  /** @type {any} */
  const panel = {
    id: "models",
    title: "Agents",
    description: "Review LAZERS agent routes and model evidence.",
    icon: "models",
    width: 460,
    mobile: { title: "Agents", kind: "drawer", order: 20, icon: "models" },
    onFocus: activate,
    onClose: (/** @type {any} */ props) => {
      if (target?.id === props.sessionId) {
        target = undefined
        streamRequest++
        streams.closeAll()
      }
    },
    render: (/** @type {any} */ view, /** @type {any} */ props) => {
      if (typeof props.width === "number" && props.width > 0) panelWidth = props.width
      if (!options.dashboard && props.active && target?.id !== props.sessionId)
        task.defer(() => activate(props))
      return view.Memo(
        "lazers-models:" + props.sessionId,
        String(changed.Version()) +
          ":" +
          props.width +
          ":" +
          props.height +
          ":" +
          providerEditor.Version() +
          ":" +
          modelEditor.Version() +
          ":" +
          variantEditor.Version(),
        () => {
          const failure = tab === "assignments" ? settingsError : error
          const body = failure
            ? ui.col({ key: "models-error", w: "full", gap: 8, px: 16, py: 16 }, [
                ui.text("Agents could not be loaded", {
                  size: 13,
                  weight: "semibold",
                  color: "status-danger",
                }),
                ui.text(failure, { size: 12, color: "text-weak", wrap: true, shrink: true }),
                ui.button({ text: "Retry", variant: "outline", onPress: () => void read() }),
              ])
            : loading && !data && tab === "assignments"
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
                  py: 10,
                  align: "center",
                  wrap: true,
                },
                [
                  ui.text("Agents", { size: metrics.title, weight: "semibold" }),
                  ...["compare", "assignments"].map((value) =>
                    ui.button({
                      key: "models-tab-" + value,
                      text: value === "compare" ? "Compare" : "Assignments",
                      size: "small",
                      variant: tab === value ? "outline" : "ghost",
                      onPress: () => {
                        tab = value
                        changed.Fire()
                      },
                    }),
                  ),
                  ui.col({ grow: 1, minW: 0 }),
                  ui.button({
                    text: tab === "compare" ? "Refresh benchmarks" : "Refresh",
                    variant: "ghost",
                    size: "small",
                    onPress: () => void (tab === "compare" ? refreshBenchmarks() : read()),
                  }),
                ],
              ),
              tab === "compare"
                ? ui.row(
                    {
                      key: "models-filters",
                      w: "full",
                      px: 16,
                      pb: 8,
                      gap: 4,
                      align: "center",
                      wrap: true,
                    },
                    [
                      ui.button({
                        key: "models-filter-persona",
                        text: personaFilter || "All personas",
                        variant: "outline",
                        size: "small",
                        onPress: () => void chooseFilter("persona"),
                      }),
                      ui.button({
                        key: "models-filter-task",
                        text: taskKindFilter || "All kinds",
                        variant: "outline",
                        size: "small",
                        onPress: () => void chooseFilter("taskKind"),
                      }),
                      ui.col({ grow: 1, minW: 0 }),
                      ui.row({ key: "models-compare-modes", gap: 2, align: "center" }, [
                        ...[
                          ["observed", "Your runs"],
                          ["projected", "Projected"],
                          ["benchmark", "Benchmark"],
                        ].map(([value, label]) =>
                          ui.button({
                            key: "mode-" + value,
                            text: label,
                            variant: compareMode === value ? "outline" : "ghost",
                            size: "small",
                            onPress: () => {
                              compareMode = value
                              selectedComparison = undefined
                              changed.Fire()
                            },
                          }),
                        ),
                      ]),
                    ],
                  )
                : null,
              body,
            ],
          )
        },
      )
    },
  }
  if (!options.dashboard) {
    ctx.AddPanel(panel)
    return undefined
  }

  return {
    open(
      /** @type {any} */ nextScope,
      /** @type {any} */ nextOperatorTarget = { kind: "all" },
      /** @type {any} */ nextRegistry,
    ) {
      streams.closeAll()
      streamRequest++
      target = nextScope
      dashboardOperator = nextOperatorTarget || { kind: "all" }
      dashboardRegistry = nextRegistry
      data = undefined
      comparisonData = undefined
      selectedComparison = undefined
      selectedAssignment = undefined
      assignmentScope = options.dashboard ? "shared" : "project"
      error = ""
      loading = false
      changed.Fire()
      if (target) void read()
    },
    close() {
      target = undefined
      streamRequest++
      streams.closeAll()
      data = undefined
      comparisonData = undefined
      selectedComparison = undefined
      selectedAssignment = undefined
      dashboardOperator = undefined
      dashboardRegistry = undefined
      changed.Fire()
    },
    render(/** @type {any} */ view, /** @type {any} */ dimensions) {
      if (!target) return null
      return panel.render(view, {
        sessionId: target.id,
        width: dimensions?.width,
        height: dimensions?.height,
        active: false,
      })
    },
  }
}

/** @param {WindowContext} ctx @param {any} [options] */
function createDashboardModels(ctx, options = {}) {
  const models = registerModels(ctx, { ...options, dashboard: true })
  if (!models) throw new Error("Could not initialize Dashboard Agents.")
  return models
}

module.exports = { registerModels, createDashboardModels }
