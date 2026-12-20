// @ts-check
/* global task */

const ui = require("@opencode/ui")
const { measure } = require("./token-speed-measurement")

/** @param {import("../../src/token-speed/measurement").Message[]} messages @param {number} now @param {boolean} connected @param {boolean} running */
function measureMessages(messages, now, connected, running) {
  const result = /** @type {import("../../src/token-speed/measurement").Measurement} */ (
    measure({ messages, server: "", session: "", connected, running }, now)
  )
  return {
    status: result.status,
    number: result.rate === undefined ? "0" : result.rate.toFixed(1),
    approximate: result.approximate,
    detail: [
      result.status,
      `${Math.round(result.total ?? 0)} output tokens`,
      result.duration === undefined ? "measuring" : result.duration.toFixed(1) + " s",
      result.approximate ? "Estimated from text" : "Provider counters",
    ].join(" · "),
    model: result.model,
  }
}

const defaults = Object.freeze({
  budgetEnabled: false,
  budgetProvider: "go",
  budgetMode: "monthly",
  weeklyUSD: 300,
  speedEnabled: false,
})

function localWeek(now = new Date()) {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  start.setDate(start.getDate() - start.getDay())
  const end = new Date(start)
  end.setDate(end.getDate() + 7)
  const timezone =
    typeof Intl !== "undefined" && typeof Intl.DateTimeFormat === "function"
      ? Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
      : "UTC"
  return { start: start.getTime(), end: end.getTime(), timezone }
}

/** @param {number | null} percent */
function ring(percent) {
  if (percent === null || !Number.isFinite(percent)) return { percentage: 0, tone: "text-weak" }
  return {
    percentage: Math.min(100, Math.max(0, percent)),
    tone: percent >= 100 ? "status-danger" : percent >= 80 ? "status-warning" : "text-interactive",
  }
}

/** @param {any} settings @param {any} body */
function usagePresentation(settings, body) {
  const provider = settings.budgetProvider === "go" ? "OpenCode Go" : "OpenRouter"
  if (!body || body.status !== "available")
    return {
      title: provider,
      label: "—",
      percent: null,
      detail: body?.reason || "No provider usage reading yet.",
    }
  if (settings.budgetProvider === "go") {
    const meter = body[settings.budgetMode]
    if (!meter)
      return { title: provider, label: "—", percent: null, detail: "No Go usage reading yet." }
    return {
      title: provider,
      label: Math.round(meter.percent) + "%",
      percent: meter.percent,
      detail: `${settings.budgetMode === "monthly" ? "Monthly" : "5-hour"} allowance · resets ${new Date(meter.resetsAt).toLocaleString()}`,
    }
  }
  if (body.creditUSD == null || body.byokUSD == null)
    return {
      title: provider,
      label: "—",
      percent: null,
      detail: "No spend reading yet for the configured key.",
    }
  const total = body.creditUSD + body.byokUSD
  return {
    title: provider,
    label: "$" + Math.round(total),
    percent: (total / settings.weeklyUSD) * 100,
    detail: `Credits $${Math.round(body.creditUSD)} · BYOK $${Math.round(body.byokUSD)}`,
  }
}

/** @param {WindowContext} ctx */
function registerSessionMeters(ctx) {
  const { Server, Servers, Sessions, Store } = ctx.services
  const settings = Store.Value("lazers.session-meters", defaults)
  const savedSettings = settings.Get()
  const weeklyEditor = ctx.CreateEditor(String(savedSettings?.weeklyUSD ?? defaults.weeklyUSD))
  const changed = ctx.CreateSignal()
  const usageCache = new Map()
  const messageCache = new Map()
  /** @type {any} */
  let activeProps
  let activeKey = ""
  /** @type {TaskHandle | undefined} */
  let leaseTimer
  /** @type {TaskHandle | undefined} */
  let messageRefresh
  let messageReading = false
  let leaseGeneration = 0

  function config() {
    return { ...defaults, ...settings.Get() }
  }

  /** @param {any} session */
  async function readUsage(session) {
    const current = config()
    if (!current.budgetEnabled || !session) return null
    const key = `${session.serverId}:${current.budgetProvider}`
    const cached = usageCache.get(key)
    if (cached && cached.until > Date.now()) return cached.pending || cached.value
    const week = localWeek()
    /** @type {{until: number, value: any, pending: Promise<any> | undefined}} */
    const entry = { until: Date.now() + 60_000, value: undefined, pending: undefined }
    const pending = Server.RpcAsync(
      "lazers.budget",
      "read",
      { provider: current.budgetProvider, ...week },
      { server: session.serverId, directory: session.directory, timeout: 20 },
    )
      .then((result) =>
        result.ok && result.json && "output" in result.json
          ? result.json.output
          : { status: "unavailable", reason: result.error || "Provider usage is unavailable." },
      )
      .catch((error) => ({ status: "unavailable", reason: String(error) }))
    entry.pending = pending
    pending.then((value) => {
      entry.value = value
    })
    usageCache.set(key, entry)
    return pending
  }

  /** @param {any} session */
  async function readMessages(session) {
    const key = `${session.serverId}:${session.id}`
    const cached = messageCache.get(key)
    if (cached?.version === session.messagesVersion) return cached.measurement
    const path = `/api/session/${encodeURIComponent(session.id)}/message?limit=8&order=desc`
    const result = await Server.RequestAsync("GET", path, undefined, { server: session.serverId })
    // OpenCode's `order=desc` response is newest-first; the shared measurement core consumes
    // the transcript in chronological order so it can identify the latest assistant turn.
    const payload = result.ok && result.json ? result.json : undefined
    const newestFirst = Array.isArray(payload)
      ? payload
      : payload && Array.isArray(payload.data)
        ? payload.data
        : []
    const messages = [...newestFirst].reverse()
    const connected = result.ok && Servers.Health(session.serverId)?.healthy !== false
    const measurement = measureMessages(messages, Date.now(), connected, session.busy)
    messageCache.set(key, { version: session.messagesVersion, measurement })
    return measurement
  }

  function stopLease() {
    leaseGeneration++
    if (leaseTimer) task.cancel(leaseTimer)
    leaseTimer = undefined
    if (messageRefresh) task.cancel(messageRefresh)
    messageRefresh = undefined
  }

  function scheduleMessages() {
    if (messageRefresh || messageReading || !activeKey || !config().speedEnabled) return
    const owner = activeKey
    const generation = leaseGeneration
    messageRefresh = task.delay(0.5, async () => {
      messageRefresh = undefined
      const session = Sessions.Routed()
      if (
        !session ||
        generation !== leaseGeneration ||
        owner !== `${session.serverId}:${session.id}` ||
        !config().speedEnabled
      )
        return
      if (messageCache.get(owner)?.version === session.messagesVersion) return
      messageReading = true
      let observed = false
      try {
        await readMessages(session)
        observed = true
        if (generation === leaseGeneration) changed.Fire()
      } catch {
        // A newer message version or route will retry.
      } finally {
        messageReading = false
        const latest = Sessions.Routed()
        if (
          observed &&
          latest &&
          activeKey === `${latest.serverId}:${latest.id}` &&
          messageCache.get(activeKey)?.version !== latest.messagesVersion
        )
          scheduleMessages()
      }
    })
  }

  /** @param {any} props */
  function activate(props) {
    activeProps = props
    const session = props?.sessionId ? Sessions.Get(props.sessionId, props.server) : null
    const key = props?.active && session ? `${session.serverId}:${session.id}` : ""
    if (key === activeKey) return
    stopLease()
    activeKey = key
    if (!session || !props.active) return
    if (config().speedEnabled) scheduleMessages()
    if (!config().budgetEnabled) return
    const generation = leaseGeneration
    const refresh = async () => {
      if (generation !== leaseGeneration || activeKey !== key) return
      const current = config()
      if (!current.budgetEnabled) return
      await readUsage(session)
      if (generation === leaseGeneration) changed.Fire()
      if (generation === leaseGeneration && activeKey === key && config().budgetEnabled) {
        leaseTimer = task.delay(60, () => void refresh())
      }
    }
    void refresh()
  }

  /** @param {any} props */
  function meterHeader(props) {
    const session = props.sessionId ? Sessions.Get(props.sessionId, props.server) : null
    const nextKey = props.active && session ? `${session.serverId}:${session.id}` : ""
    if (nextKey !== activeKey) task.defer(() => activate(props))
    if (!session || !props.active) return null
    const current = config()
    if (!current.budgetEnabled && !current.speedEnabled) return null
    const budget = usagePresentation(
      current,
      usageCache.get(`${session.serverId}:${current.budgetProvider}`)?.value,
    )
    const speed = messageCache.get(`${session.serverId}:${session.id}`)?.measurement
    const children = []
    if (current.budgetEnabled) {
      const value = ring(budget.percent)
      const tone = /** @type {import("@opencode/ui").Color} */ (value.tone)
      children.push(
        ui.row(
          {
            key: "lazers-budget",
            role: "button",
            label: `${budget.title}. Open LAZERS usage settings.`,
            cursor: "pointer",
            gap: 4,
            px: 6,
            h: 26,
            align: "center",
            help: `${budget.title} · ${budget.detail}`,
            onPress: () => ctx.GetService("Layout").OpenSettings("lazers-session-meters"),
          },
          [
            ui.progressCircle({ percentage: value.percentage, size: 16, progress: tone }),
            ui.text(budget.label, { size: 12, color: tone, noWrap: true }),
          ],
        ),
      )
    }
    if (current.speedEnabled)
      children.push(
        ui.button({
          key: "lazers-speed",
          text: (speed?.number || "0") + " tok/s",
          variant: "ghost",
          size: "small",
          help: speed?.detail || "No measured request yet",
          onPress: () => ctx.GetService("Layout").OpenSettings("lazers-session-meters"),
        }),
      )
    return ui.row({ key: "lazers-session-meters", gap: 2, align: "center" }, children)
  }

  ctx.AddSlot({
    id: "session-meters",
    at: "session.header",
    order: 80,
    render: (view, props) =>
      view.Memo(
        "lazers-session-meters:" + (props.sessionId || "none"),
        String(changed.Version()),
        () => meterHeader(props),
      ),
  })
  Sessions.Changed.Connect((session) => {
    if (activeKey !== `${session.serverId}:${session.id}`) return
    const current = config()
    if (!current.speedEnabled) return
    const cached = messageCache.get(`${session.serverId}:${session.id}`)
    if (cached?.version === session.messagesVersion) return
    scheduleMessages()
  })
  Sessions.RoutedChanged.Connect(() => {
    if (activeProps) task.defer(() => activate(activeProps))
  })
  settings.Changed.Connect(() => {
    usageCache.clear()
    messageCache.clear()
    activeKey = ""
    stopLease()
    if (activeProps) task.defer(() => activate(activeProps))
    changed.Fire()
  })

  ctx.AddSettingsPage({
    id: "lazers-session-meters",
    title: "LAZERS Usage",
    description: "Read-only provider usage and token-speed indicators for session headers.",
    icon: "activity",
    render: (view) => {
      const current = config()
      /** @param {any} patch */
      const set = (patch) => settings.Set({ ...current, ...patch })
      return ui.col(
        { key: "lazers-session-meter-settings", w: "full", gap: 16, px: 20, py: 16, scrollY: true },
        [
          ui.settingsList({ key: "lazers-budget-settings" }, [
            ui.settingsRow(
              {
                id: "budget-enabled",
                title: "Show usage ring",
                description: "Read-only provider usage in the session header.",
              },
              ui.switch({
                label: "Show usage ring",
                checked: current.budgetEnabled,
                onChange: (value) => set({ budgetEnabled: value }),
              }),
            ),
            ui.settingsRow(
              { id: "budget-provider", title: "Provider" },
              ui.select({
                label: "Provider",
                value: current.budgetProvider,
                options: [
                  { value: "go", label: "OpenCode Go" },
                  { value: "openrouter", label: "OpenRouter" },
                ],
                onChange: (value) => set({ budgetProvider: value }),
              }),
            ),
            ...(current.budgetProvider === "go"
              ? [
                  ui.settingsRow(
                    { id: "budget-mode", title: "Allowance" },
                    ui.select({
                      label: "Allowance",
                      value: current.budgetMode,
                      options: [
                        { value: "monthly", label: "Monthly" },
                        { value: "rolling", label: "Rolling 5-hour" },
                      ],
                      onChange: (value) => set({ budgetMode: value }),
                    }),
                  ),
                ]
              : []),
            ui.settingsRow(
              {
                id: "budget-weekly",
                title: "Weekly budget",
                description: "Used for the OpenRouter percentage only.",
              },
              ui.field({
                label: "Weekly budget in US dollars",
                editor: weeklyEditor,
                onSubmit: (event) => {
                  const number = Number(event.text)
                  if (Number.isFinite(number) && number > 0) set({ weeklyUSD: number })
                },
              }),
            ),
          ]),
          ui.settingsList({ key: "lazers-speed-settings" }, [
            ui.settingsRow(
              {
                id: "speed-enabled",
                title: "Show token speed",
                description: "Measures the latest request from bounded session messages.",
              },
              ui.switch({
                label: "Show token speed",
                checked: current.speedEnabled,
                onChange: (value) => set({ speedEnabled: value }),
              }),
            ),
          ]),
        ],
      )
    },
  })
}

module.exports = { registerSessionMeters, measureMessages }
