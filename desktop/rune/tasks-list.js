// @ts-check

/**
 * Render the task browser without owning its data or transport.
 *
 * The controller supplies a stable page of TaskSummary-like values and calls the actions. Keeping
 * this component deliberately presentation-only means a late RPC cannot replace a user's current
 * selection, and makes the same list useful from Settings and the task workspace.
 *
 * @param {typeof import("@opencode/ui")} view
 * @param {{items?: readonly TaskListItem[], selectedID?: string | null, loading?: boolean, error?: unknown, next?: string | null, includeCompleted?: boolean}} state
 * @param {{select?: (taskID: string) => void, more?: () => void, refresh?: () => void, toggleCompleted?: () => void}} actions
 */
function renderTasksList(view, state, actions) {
  const items = Array.isArray(state?.items) ? state.items : []
  const loading = Boolean(state?.loading)
  const error = state?.error == null ? "" : String(state.error)
  const selectedID = state?.selectedID ?? null
  const refresh = typeof actions?.refresh === "function" ? actions.refresh : () => {}
  const select = typeof actions?.select === "function" ? actions.select : () => {}
  const more = typeof actions?.more === "function" ? actions.more : () => {}

  const children = []
  if (error) {
    children.push(
      view.col(
        { key: "tasks-error", w: "full", gap: 8, px: 12, py: 10, radius: 6, fill: "surface-1" },
        [
          view.text("Tasks could not be loaded", {
            size: 13,
            weight: "semibold",
            color: "status-danger",
          }),
          view.text(error, { size: 12, color: "text-weak", wrap: true, shrink: true }),
          view.button({ text: "Retry", variant: "outline", onPress: refresh }),
        ],
      ),
    )
  }

  if (loading && items.length === 0) {
    children.push(
      view.col({ key: "tasks-loading", w: "full", minH: 96, gap: 8, center: true }, [
        view.loader({}),
        view.text("Loading tasks…", { size: 12, color: "text-weak" }),
      ]),
    )
  } else if (!loading && !error && items.length === 0) {
    children.push(
      view.col({ key: "tasks-empty", w: "full", minH: 96, gap: 4, center: true }, [
        view.text("No tasks yet", { size: 13, weight: "semibold" }),
        view.text("Submitted tasks will appear here.", {
          size: 12,
          color: "text-weak",
          wrap: true,
        }),
      ]),
    )
  } else if (items.length > 0) {
    children.push(
      view.listbox(
        {
          key: "tasks-listbox",
          label: "Tasks",
          focusGroup: true,
          w: "full",
          minH: 0,
          shrink: true,
          gap: 4,
        },
        items.map((item) =>
          taskOption(view, item, taskIDOf(item) === selectedID, () => select(taskIDOf(item))),
        ),
      ),
    )
  }

  if (loading && items.length > 0) {
    children.push(
      view.row(
        { key: "tasks-loading-more", w: "full", gap: 8, py: 8, align: "center", center: true },
        [view.loader({}), view.text("Loading more tasks…", { size: 12, color: "text-weak" })],
      ),
    )
  } else if (state?.next && items.length > 0) {
    children.push(
      view.row({ key: "tasks-more", w: "full", py: 8, center: true }, [
        view.button({ text: "Load more", variant: "ghost", onPress: more }),
      ]),
    )
  }

  return view.col(
    { key: "tasks-list", w: "full", h: "full", minW: 0, minH: 0, gap: 8, px: 12, py: 10 },
    [
      view.row({ key: "tasks-toolbar", w: "full", gap: 8, align: "center" }, [
        view.text("Tasks", { size: 14, weight: "semibold", grow: 1, shrink: true }),
        view.button({
          key: "tasks-completed",
          text: state.includeCompleted ? "Hide completed" : "Show completed",
          variant: "ghost",
          disabled: loading,
          onPress: actions.toggleCompleted,
        }),
        view.button({ text: "Refresh", variant: "ghost", disabled: loading, onPress: refresh }),
      ]),
      view.col({ key: "tasks-scroll", w: "full", grow: 1, minH: 0, scrollY: true }, children),
    ],
  )
}

/**
 * @param {typeof import("@opencode/ui")} view
 * @param {TaskListItem} item
 * @param {boolean} selected
 * @param {() => void} onPress
 */
function taskOption(view, item, selected, onPress) {
  const taskID = taskIDOf(item)
  const status = statusView(item.status ?? item.state)
  const reference = item.reference ? String(item.reference) : ""
  const title = String(item.title || item.objective || "Untitled task")
  const reason =
    item.reason && (status.tone === "status-danger" || status.tone === "status-warning")
      ? String(item.reason)
      : ""
  return view.option(
    {
      key: "task:" + taskID,
      label: (reference ? reference + " · " : "") + title,
      selected,
      onPress,
      direction: "row",
      w: "full",
      px: 10,
      py: 9,
      gap: 10,
      radius: 6,
      align: "start",
      hover: "surface-hover",
      hoverTransition: "instant",
    },
    [
      view.col({ key: "task-copy", grow: 1, shrink: true, minW: 0, gap: 3 }, [
        view.row({ w: "full", gap: 6, align: "center" }, [
          reference
            ? view.text(reference, { size: 11, mono: true, color: "text-weak", shrink: true })
            : null,
          view.text(title, { size: 13, weight: "semibold", grow: 1, shrink: true, wrap: true }),
        ]),
        reason
          ? view.text(reason, { size: 11, color: "text-weak", wrap: true, shrink: true })
          : null,
      ]),
      view.text(status.label, { size: 11, weight: "semibold", color: status.tone, shrink: true }),
    ],
  )
}

/** @param {TaskListItem} item */
function taskIDOf(item) {
  return String(item.taskID ?? item.id ?? "")
}

/**
 * @param {unknown} value
 * @returns {{label: string, tone: import("@opencode/ui").Color}}
 */
function statusView(value) {
  const normalized = String(value || "").toLowerCase()
  /** @type {Record<string, string>} */
  const labels = {
    submitted: "Proposed",
    queued: "Queued",
    ready: "Ready",
    running: "Running",
    verifying: "Verifying",
    accepted: "Accepted",
    incorporated: "Integrated",
    integrated: "Integrated",
    failed: "Failed",
    exhausted: "Failed",
    cancelled: "Cancelled",
    canceled: "Cancelled",
    blocked: "Blocked",
  }
  const label =
    labels[normalized] ||
    (normalized ? normalized[0].toUpperCase() + normalized.slice(1) : "Unknown")
  const tone =
    normalized === "incorporated" || normalized === "integrated"
      ? "status-success"
      : normalized === "failed" || normalized === "exhausted"
        ? "status-danger"
        : normalized === "blocked" || normalized === "cancelled" || normalized === "canceled"
          ? "status-warning"
          : normalized === "running" || normalized === "verifying" || normalized === "ready"
            ? "text-interactive"
            : "text-weak"
  return { label, tone }
}

/** @typedef {{taskID?: string, id?: string, reference?: string, title?: string, objective?: string, status?: string, state?: string, reason?: string | null}} TaskListItem */

module.exports = renderTasksList
