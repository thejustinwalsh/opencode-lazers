// @ts-check

const { metrics } = require("./tasks-controls")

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
      view.col({ key: "tasks-loading", w: "full", minH: 68, gap: 8, center: true }, [
        view.loader({}),
        view.text("Loading tasks…", { size: 12, color: "text-weak" }),
      ]),
    )
  } else if (!loading && !error && items.length === 0) {
    children.push(
      view.col({ key: "tasks-empty", w: "full", minH: 68, gap: 4, center: true }, [
        view.text("No tasks in this view.", {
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
          gap: 0,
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
    {
      key: "tasks-scroll",
      w: "full",
      h: "full",
      minH: 0,
      minW: 0,
      scrollY: true,
      px: 8,
      pb: 8,
    },
    children,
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
  return view.option(
    {
      key: "task:" + taskID,
      label: [reference, title, status.label].filter(Boolean).join(", "),
      help: item.reason || status.label,
      selected,
      onPress,
      direction: "row",
      w: "full",
      h: metrics.rowHeight,
      pl: 30,
      pr: 8,
      gap: metrics.rowGap,
      radius: 6,
      align: "center",
      fill: selected ? "surface-selected" : undefined,
      hover: "surface-hover",
      hoverTransition: "instant",
    },
    [
      reference
        ? view.text(reference, {
            size: metrics.reference,
            mono: true,
            tabular: true,
            color: "text-weak",
            minW: 43,
            noWrap: true,
          })
        : null,
      view.text(title, {
        size: metrics.body,
        color:
          item.status === "cancelled" || item.status === "incorporated"
            ? "text-base"
            : "text-strong",
        grow: 1,
        shrink: true,
        minW: 0,
        truncate: true,
        noWrap: true,
      }),
      statusGlyph(view, item.status ?? item.state),
    ],
  )
}

/** @param {typeof import("@opencode/ui")} view @param {string | undefined} state */
function statusGlyph(view, state) {
  const status = statusView(state)
  const icon =
    state === "cancelled"
      ? "minus"
      : state === "accepted" || state === "incorporated"
        ? "check"
        : state === "failed" || state === "exhausted"
          ? "close"
          : null
  return view.col(
    { w: 14, h: 14, radius: 7, border: status.tone, borderWidth: 1.25, center: true },
    [icon ? view.icon(icon, { size: 10, color: status.tone }) : null],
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
        : normalized === "blocked"
          ? "status-warning"
          : normalized === "running" || normalized === "verifying" || normalized === "ready"
            ? "text-interactive"
            : "text-weak"
  return { label, tone }
}

/** @typedef {{taskID?: string, id?: string, reference?: string, title?: string, objective?: string, status?: string, state?: string, reason?: string | null}} TaskListItem */

module.exports = { renderTasksList, statusGlyph }
