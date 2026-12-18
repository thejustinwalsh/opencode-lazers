// @ts-check
/* global task */

const pluginUi = require("@opencode/ui")

const muted = Object.freeze({ size: 12, color: "text-weak", wrap: true, shrink: true })
const body = Object.freeze({ size: 13, wrap: true, shrink: true })
const row = Object.freeze({ w: "full", minW: 0, gap: 8, align: "center", wrap: true })

/**
 * Native Rune version of the retained Gambits project controls. Gambits remains an explicit
 * research feature. Loading is read-only and writes are available only from the routed Architect
 * session, as enforced by the server RPC.
 *
 * @param {WindowContext} ctx
 */
function registerGambits(ctx) {
  const { Layout, Server, Sessions } = ctx.services
  const changed = ctx.CreateSignal()
  /** @type {{id: string, serverId: string, directory: string} | undefined} */
  let session
  /** @type {any} */
  let data
  let error = ""
  let notice = ""
  let busy = ""
  let request = 0
  let used = false

  function currentSession() {
    const routed = Sessions.Routed()
    if (!routed) return undefined
    return { id: routed.id, serverId: routed.serverId, directory: routed.directory }
  }

  /** @param {NonNullable<typeof session>} target @param {string} method @param {object} input */
  async function rpc(target, method, input) {
    const result = await Server.RpcAsync("lazers.gambits", method, input, {
      server: target.serverId,
      directory: target.directory,
      timeout: method === "read" ? 12 : 30,
    })
    if (!result.ok || !result.json || !("output" in result.json))
      throw new Error(result.error || "OpenCode could not load Gambits (" + result.status + ").")
    return result.json.output
  }

  async function refresh() {
    const target = session
    if (!target) return
    const token = ++request
    try {
      const result = await rpc(target, "read", { sessionID: target.id })
      if (token !== request || task.signal.aborted || target !== session) return
      data = result
      error = ""
    } catch (cause) {
      if (token === request && !task.signal.aborted && target === session)
        error = String(cause instanceof Error ? cause.message : cause)
    } finally {
      if (token === request && !task.signal.aborted) changed.Fire()
    }
  }

  /** @param {{id: string, serverId: string, directory: string} | undefined} next */
  function setSession(next) {
    if (
      session?.id === next?.id &&
      session?.serverId === next?.serverId &&
      session?.directory === next?.directory
    )
      return
    request++
    session = next
    data = undefined
    error = ""
    notice = ""
    busy = ""
    changed.Fire()
    if (next) void refresh()
  }

  /** @param {string} method @param {object} input @param {string} label */
  async function perform(method, input, label) {
    const target = session
    if (!target || busy) return
    busy = label
    error = ""
    notice = ""
    changed.Fire()
    try {
      const result = await rpc(target, method, { sessionID: target.id, ...input })
      if (target !== session || task.signal.aborted) return
      if (result?.ok === false) throw new Error(result.message)
      notice = "Gambit settings updated."
      await refresh()
    } catch (cause) {
      if (target === session && !task.signal.aborted)
        error = String(cause instanceof Error ? cause.message : cause)
    } finally {
      if (target === session && !task.signal.aborted) {
        busy = ""
        changed.Fire()
      }
    }
  }

  function sessionChanged() {
    setSession(currentSession())
  }
  Sessions.RoutedChanged.Connect(sessionChanged)
  ctx.BindHotState(
    () => ({ session: session && { ...session } }),
    /** @param {{session?: {id: string, serverId: string, directory: string}} | undefined} state */
    (state) => {
      if (state?.session) setSession(state.session)
    },
  )

  /** @param {any} view */
  function inventoryView(view) {
    const inventory = data?.inventory
    if (!inventory)
      return view.text("No package inventory has been recorded for this project.", muted)
    const resolved = inventory.packages.filter(
      (/** @type {any} */ item) => item.versionStatus === "resolved",
    ).length
    return view.col(
      { key: "gambit-inventory", w: "full", gap: 4, px: 12, py: 10, radius: 6, fill: "surface-1" },
      [
        view.text(inventory.workspaceDirectory, muted),
        view.text(
          resolved +
            " resolved package uses · " +
            inventory.unsupported.length +
            " unsupported inputs · " +
            inventory.coverage.scannedFiles +
            " source files scanned",
          body,
        ),
        view.text("Revision " + (inventory.sourceRevision || "unavailable"), muted),
      ],
    )
  }

  /** @param {any} view */
  function candidateRows(view) {
    const candidates = Array.isArray(data?.candidates) ? data.candidates : []
    if (!candidates.length)
      return [view.text("No Gambit candidates have been recorded yet.", muted)]
    return candidates.slice(0, 100).map((/** @type {any} */ candidate) =>
      view.col(
        {
          key: "candidate:" + candidate.id,
          w: "full",
          gap: 3,
          px: 10,
          py: 8,
          radius: 5,
          fill: "surface-1",
        },
        [
          view.row(row, [
            view.text(candidate.packageName + "@" + candidate.packageVersion, {
              ...body,
              grow: 1,
            }),
            view.text(candidate.state, {
              ...muted,
              color: candidate.state === "active" ? "status-success" : "text-weak",
            }),
          ]),
          view.text(candidate.gambitID + " · revision " + candidate.revision, muted),
        ],
      ),
    )
  }

  /** @param {any} view */
  function historyRows(view) {
    const history = Array.isArray(data?.history) ? data.history : []
    if (!history.length) return [view.text("No guidance deliveries have been recorded yet.", muted)]
    return history.slice(0, 10).map((/** @type {any} item */ item) =>
      view.col(
        {
          key: "delivery:" + item.id,
          w: "full",
          gap: 3,
          px: 10,
          py: 8,
          radius: 5,
          fill: "surface-1",
        },
        [
          view.row(row, [
            view.text(item.taskID, { ...body, mono: true, grow: 1, shrink: true }),
            view.text(item.taskState || "unknown", muted),
          ]),
          view.text(
            (item.attemptState || "unknown") + " · " + new Date(item.createdAt).toLocaleString(),
            muted,
          ),
          view.text(JSON.stringify(item.receipt).slice(0, 2000), {
            ...muted,
            mono: true,
            maxH: 80,
          }),
        ],
      ),
    )
  }

  /** @param {any} view */
  function render(view) {
    const controlsDisabled = !session || Boolean(busy)
    const status = data?.latestRun
      ? data.latestRun.purpose + " · " + data.latestRun.state
      : data?.initializedAt
        ? "Initialized"
        : "Not initialized"
    return view.col(
      {
        key: "gambits-page",
        w: "full",
        h: "full",
        minH: 0,
        minW: 0,
        scrollY: true,
        gap: 16,
        px: 20,
        py: 16,
      },
      [
        view.row(row, [
          view.col({ grow: 1, minW: 0, gap: 3 }, [
            view.text("Gambits", { size: 16, weight: "semibold" }),
            view.text("Evidence-linked package guidance for this project.", muted),
          ]),
          view.button({
            text: busy === "refresh" ? "Refreshing…" : "Refresh",
            variant: "ghost",
            disabled: controlsDisabled || busy === "refresh",
            onPress: () => {
              busy = "refresh"
              changed.Fire()
              void refresh().finally(() => {
                busy = ""
                changed.Fire()
              })
            },
          }),
        ]),
        error
          ? view.col(
              { key: "gambits-error", gap: 5, px: 12, py: 10, radius: 6, fill: "surface-1" },
              [
                view.text("Gambits unavailable", { ...body, color: "status-danger" }),
                view.text(error, muted),
                view.button({ text: "Retry", variant: "outline", onPress: () => void refresh() }),
              ],
            )
          : null,
        notice ? view.text(notice, { ...muted, color: "status-success" }) : null,
        view.col({ key: "gambits-status", w: "full", gap: 8 }, [
          view.text("Research status", { size: 13, weight: "semibold" }),
          view.row(row, [
            view.text(status, body),
            view.text(
              data?.nextDueAt
                ? "Next weekly review " + new Date(data.nextDueAt).toLocaleDateString()
                : "",
              muted,
            ),
          ]),
          data?.route
            ? view.text("Builder route · " + data.route.providerID + "/" + data.route.id, muted)
            : view.text("No Gambit Builder route is configured.", muted),
        ]),
        view.col({ key: "gambits-inventory-section", w: "full", gap: 8 }, [
          view.text("Package-use inventory", { size: 13, weight: "semibold" }),
          inventoryView(view),
        ]),
        view.col({ key: "gambits-controls", w: "full", gap: 8 }, [
          view.text("Research controls", { size: 13, weight: "semibold" }),
          view.row({ ...row, wrap: true }, [
            view.button({
              text: busy === "initialize" ? "Starting…" : "Initialize",
              variant: "outline",
              disabled: controlsDisabled,
              onPress: () => void perform("initialize", {}, "initialize"),
            }),
            view.button({
              text: busy === "retry" ? "Retrying…" : "Retry",
              variant: "outline",
              disabled: controlsDisabled,
              onPress: () => void perform("retry", {}, "retry"),
            }),
            view.button({
              text: busy === "review" ? "Reviewing…" : "Review now",
              variant: "outline",
              disabled: controlsDisabled,
              onPress: () => void perform("reviewNow", {}, "review"),
            }),
            view.button({
              text: "Weekly",
              variant: data?.reviewInterval === "weekly" ? "solid" : "ghost",
              disabled: controlsDisabled,
              onPress: () => void perform("setReviewInterval", { interval: "weekly" }, "weekly"),
            }),
            view.button({
              text: "Off",
              variant: data?.reviewInterval === "off" ? "solid" : "ghost",
              disabled: controlsDisabled,
              onPress: () => void perform("setReviewInterval", { interval: "off" }, "off"),
            }),
          ]),
        ]),
        view.col({ key: "gambits-delivery", w: "full", gap: 8 }, [
          view.text("Task guidance", { size: 13, weight: "semibold" }),
          view.text(
            "Optional delivery and interleaved candidate trials. Disabling delivery preserves history.",
            muted,
          ),
          view.row({ ...row, wrap: true }, [
            view.button({
              text: data?.deliveryPolicy?.enabled ? "Disable delivery" : "Enable delivery",
              variant: "outline",
              disabled: controlsDisabled || !data,
              onPress: () =>
                void perform(
                  "setDeliveryPolicy",
                  {
                    enabled: !data?.deliveryPolicy?.enabled,
                    trials: data?.deliveryPolicy?.trials ?? true,
                  },
                  "delivery",
                ),
            }),
            view.button({
              text: data?.deliveryPolicy?.trials ? "Disable trials" : "Enable trials",
              variant: "ghost",
              disabled: controlsDisabled || !data,
              onPress: () =>
                void perform(
                  "setDeliveryPolicy",
                  {
                    enabled: data?.deliveryPolicy?.enabled ?? true,
                    trials: !data?.deliveryPolicy?.trials,
                  },
                  "trials",
                ),
            }),
          ]),
        ]),
        view.col({ key: "gambits-candidates", w: "full", gap: 8 }, [
          view.text("Guidance candidates", { size: 13, weight: "semibold" }),
          ...candidateRows(view),
        ]),
        view.col({ key: "gambits-history", w: "full", gap: 8 }, [
          view.text("Delivered guidance", { size: 13, weight: "semibold" }),
          view.text("Recent delivery receipts are bounded to the latest ten records.", muted),
          ...historyRows(view),
        ]),
        view.text(
          "Research is observational. Candidates remain unevaluated until evidence supports them.",
          muted,
        ),
      ],
    )
  }

  ctx.AddSettingsPage({
    id: "gambits",
    title: "LAZERS Gambits",
    description: "Evidence-linked package guidance and delivery policy.",
    icon: "sparkles",
    render: (view) => {
      if (!used) {
        used = true
        task.defer(() => {
          setSession(currentSession())
        })
      }
      return view.Memo("gambits", String(changed.Version()), () => render(pluginUi))
    },
  })
  ctx.AddCommand({
    id: "gambits",
    title: "LAZERS: Gambits",
    run: () => Layout.OpenSettings("gambits"),
  })
}

module.exports = { registerGambits }
