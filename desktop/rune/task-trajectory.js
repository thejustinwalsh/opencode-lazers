// @ts-check
/* global task */

const ui = require("@opencode/ui")
const metrics = require("./ui-metrics").trajectory

/** @typedef {{id: string, server: string, directory: string}} TaskSession */
/** @typedef {{rows: Array<any>, total: number, next: string|null}} Page */
/** @typedef {any} FoundTask */

const ROW = Object.freeze({ w: "full", minW: 0, gap: 8, align: "center" })
const LABEL = Object.freeze({
  size: 11,
  lineHeight: 14,
  color: "text-weak",
  wrap: true,
  shrink: true,
})
const BODY = Object.freeze({
  size: metrics.body,
  lineHeight: 16,
  color: "text-base",
  wrap: true,
  shrink: true,
})
const CARD = Object.freeze({
  w: "full",
  minW: 0,
  gap: 8,
  px: 12,
  py: 10,
  fill: "surface-1",
  radius: 7,
})

/** @param {unknown} value */
function stringOf(value) {
  if (value === undefined || value === null) return ""
  return typeof value === "string" ? value : String(value)
}

/** @param {unknown} value */
function titleOf(value) {
  return stringOf(value)
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
}

/** @param {unknown} value */
function colorOf(value) {
  const state = stringOf(value).toLowerCase()
  if (["succeeded", "passed", "integrated", "merged", "accepted"].includes(state))
    return "status-success"
  if (["failed", "error", "cancelled", "closed"].includes(state)) return "status-danger"
  if (["waiting", "blocked", "paused"].includes(state)) return "status-warning"
  return "text-strong"
}

/** @param {any} detail */
function currentState(detail) {
  return detail?.execution?.state || detail?.recordedState || detail?.task?.status || "submitted"
}

/** @param {any} row */
function rowTitle(row) {
  const files = filePaths(row)
  return (
    titleOf(row?.tool || row?.title || row?.event || row?.kind || "Recorded event") +
    (files.length ? " · " + files.slice(0, 2).join(", ") : "")
  )
}

/** @param {any} row */
function rowSubtitle(row) {
  return [row?.kind, row?.status, row?.route].filter(Boolean).map(titleOf).join(" · ")
}

/** @param {any} row @param {{Date: Function}} i18n */
function rowTime(row, i18n) {
  return row?.at === null || row?.at === undefined ? "" : i18n.Date(row.at, "time")
}

/** @param {any} row @param {any} target @param {any} actions @param {{Date: Function}} i18n */
function eventOption(row, target, actions, i18n) {
  const selected = row.id === actions.selectedID
  const title = rowTitle(row)
  const subtitle = rowSubtitle(row)
  return ui.option(
    {
      key: "event:" + row.id,
      label: title,
      selected,
      onPress: () => actions.select(row.id),
      direction: "row",
      w: "full",
      minW: 0,
      px: 8,
      py: 4,
      gap: 7,
      radius: 3,
      align: "center",
      fill: selected ? "surface-2" : undefined,
      help: [title, subtitle, rowTime(row, i18n)].filter(Boolean).join(" · "),
      hover: "surface-hover",
      hoverTransition: "instant",
    },
    [
      ui.text(
        typeof actions.start === "number" && typeof row.at === "number"
          ? elapsedLabel(row.at - actions.start)
          : rowTime(row, i18n),
        { ...LABEL, mono: true, w: 62, wrap: false, truncate: true },
      ),
      ui.box({ w: 5, h: 5, radius: 3, fill: row.status ? colorOf(row.status) : "text-weak" }),
      ui.text(title, { ...BODY, grow: 1, minW: 0, wrap: false, truncate: true }),
      ui.text(titleOf(row.status || row.kind), {
        ...LABEL,
        color: row.status ? colorOf(row.status) : "text-weak",
        noWrap: true,
      }),
      row.sessionID
        ? ui.iconButton({
            icon: "arrow-up-right",
            label: "Open event session",
            size: "small",
            onPress: () => actions.openSession(row.sessionID, target.scope.server),
          })
        : null,
    ],
  )
}

/** @param {any} row @param {{Date: Function}} i18n @param {((row: any, path: string) => void) | undefined} openFile */
function inspector(row, i18n, openFile) {
  if (!row) return null
  return ui.col({ ...CARD, key: "event-inspector", maxH: 155, scrollY: true, gap: 4 }, [
    ui.row(ROW, [
      ui.text(rowTitle(row), { ...BODY, weight: "medium", grow: 1 }),
      ui.text(titleOf(row.status || row.kind), { size: 12, color: colorOf(row.status) }),
    ]),
    ui.row({ ...ROW, wrap: true }, [
      ui.text(rowTime(row, i18n) || "Time unavailable", LABEL),
      ui.text(row.kind ? titleOf(row.kind) : "Recorded event", LABEL),
    ]),
    row.kind !== "check" && (row.from || row.to)
      ? ui.text("Transition · " + [row.from, row.to].filter(Boolean).map(titleOf).join(" → "), BODY)
      : null,
    row.route ? ui.text("Route · " + row.route, { ...LABEL, mono: true }) : null,
    row.startedAt || row.endedAt
      ? ui.text(
          "Timing · " +
            [row.startedAt, row.endedAt]
              .filter((value) => value !== null && value !== undefined)
              .map((value) => i18n.Date(value, "time"))
              .join(" → "),
          LABEL,
        )
      : null,
    row.inputTokens || row.outputTokens
      ? ui.text(
          "Tokens · " +
            [
              row.inputTokens ? "in " + row.inputTokens : "",
              row.outputTokens ? "out " + row.outputTokens : "",
            ]
              .filter(Boolean)
              .join(" · "),
          LABEL,
        )
      : null,
    row.errorType ? ui.text("Error · " + row.errorType, { ...BODY, color: "status-danger" }) : null,
    ...filePaths(row).map((path) =>
      openFile && row.sessionID
        ? ui.button({
            key: "trajectory-file:" + path,
            text: path,
            size: "small",
            variant: "ghost",
            icon: "arrow-up-right",
            onPress: () => openFile(row, path),
          })
        : ui.text(path, { ...LABEL, key: "trajectory-file:" + path, mono: true }),
    ),
    row.sessionID
      ? ui.text("Session · " + row.sessionID, {
          size: 11,
          mono: true,
          color: "text-weak",
          wrap: true,
          shrink: true,
        })
      : null,
    ui.text("Record " + row.id, {
      size: 11,
      mono: true,
      color: "text-weaker",
      wrap: true,
      shrink: true,
    }),
  ])
}

/** @param {any} detail @param {number} width */
function attemptSummary(detail, width) {
  const attempts = Array.isArray(detail?.attempts) ? detail.attempts : []
  if (!attempts.length) return null
  const complete = attempts.every((/** @type {any} */ a) => Number.isFinite(a.tokenCount))
  const total = complete
    ? attempts.reduce((/** @type {number} */ n, /** @type {any} */ a) => n + a.tokenCount, 0)
    : null
  return ui.col({ w: "full", key: "attempt-summary", gap: 5 }, [
    ui.row(ROW, [
      ui.text("Attempts · " + attempts.length, { ...LABEL, size: 12, grow: 1 }),
      total !== null ? ui.text(total + " tokens", LABEL) : null,
    ]),
    ui.col(
      {
        w: "full",
        gap: 2,
        pad: 3,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 0.5,
        radius: 7,
        maxH: 105,
        scrollY: true,
      },
      attempts.map((/** @type {any} */ a, /** @type {number} */ i) => {
        const model = [a.model?.providerID || a.model?.provider, a.model?.id]
          .filter(Boolean)
          .join("/")
        const tone = colorOf(a.state)
        return ui.row(
          {
            ...ROW,
            gap: 6,
            key: "attempt:" + (a.id || i),
            px: 6,
            h: 28,
            shrink: false,
            radius: 4,
            fill: "surface-2",
            help: model,
          },
          [
            ui.text("#" + (a.number || i + 1), { ...LABEL, mono: true }),
            ui.text(titleOf(a.state), { size: 12, color: tone, noWrap: true }),
            ui.text(a.model?.id || "", { ...LABEL, minW: 0, grow: 1, wrap: false, truncate: true }),
            total > 0 && width >= 395
              ? ui.box({ w: 48, h: 3, radius: 2, fill: "border-base" }, [
                  ui.box({ w: (48 * a.tokenCount) / total, h: 3, radius: 2, fill: tone }),
                ])
              : null,
            a.tokenCount != null
              ? ui.text(a.tokenCount + " tok", {
                  ...LABEL,
                  w: 65,
                  textAlign: "end",
                  wrap: false,
                  truncate: true,
                  help: String(a.tokenCount),
                })
              : null,
            a.toolCount != null
              ? ui.text(a.toolCount + " calls", {
                  ...LABEL,
                  w: 48,
                  textAlign: "end",
                  wrap: false,
                  truncate: true,
                  help: String(a.toolCount),
                })
              : null,
          ],
        )
      }),
    ),
  ])
}

/** @param {any[]} rows */
function timelineRange(rows) {
  const times = rows.flatMap((row) =>
    [row.startedAt, row.endedAt, row.at].filter(
      (value) => typeof value === "number" && Number.isFinite(value),
    ),
  )
  if (!times.length) return undefined
  const first = Math.min(...times)
  const last = Math.max(...times)
  return { start: first, end: last }
}

/** @param {number} value */
function elapsedLabel(value) {
  const seconds = Math.max(0, Math.round(value / 1_000))
  if (value < 10_000) return "+" + (Math.max(0, value) / 1_000).toFixed(1) + "s"
  if (seconds < 60) return "+" + seconds + "s"
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  return "+" + minutes + "m" + (remainder ? " " + remainder + "s" : "")
}

/** @param {any} row @param {{start:number,end:number}} range */
function rowSpan(row, range) {
  const start = typeof row.startedAt === "number" ? row.startedAt : row.at
  const end = typeof row.endedAt === "number" ? row.endedAt : start
  if (typeof start !== "number" || !Number.isFinite(start)) return undefined
  return {
    row,
    start: Math.max(range.start, Math.min(range.end, start)),
    end: Math.max(range.start, Math.min(range.end, Math.max(start, end ?? start))),
  }
}

/** @param {any} row @returns {string[]} */
function filePaths(row) {
  const targets = row?.fileTargets
  if (Array.isArray(targets))
    return targets.filter((/** @type {any} */ value) => typeof value === "string")
  if (Array.isArray(targets?.paths))
    return targets.paths.filter((/** @type {any} */ value) => typeof value === "string")
  if (Array.isArray(targets?.files))
    return targets.files
      .map((/** @type {any} */ value) => (typeof value === "string" ? value : value?.path))
      .filter((/** @type {any} */ value) => typeof value === "string")
  return []
}

/** @param {any[]} rows */
function timelineLanes(rows) {
  const isCheck = (/** @type {any} */ row) => row.kind === "check" || row.event === "check"
  const isCall = (/** @type {any} */ row) => row.kind === "tool" || Boolean(row.tool)
  const isTransition = (/** @type {any} */ row) =>
    row.kind === "transition" || (!isCheck(row) && !isCall(row) && Boolean(row.from || row.to))
  const isFile = (/** @type {any} */ row) => filePaths(row).length > 0
  const attempts = new Map()
  for (const row of rows) {
    if (!row.attemptID) continue
    const group = attempts.get(row.attemptID) || []
    group.push(row)
    attempts.set(row.attemptID, group)
  }
  const attemptRows = [...attempts.entries()].map(
    /** @param {[string, any[]]} entry @param {number} index */ ([attemptID, group], index) => {
      const timed = group.filter(
        (/** @type {any} */ row) => typeof row.at === "number" || typeof row.startedAt === "number",
      )
      const starts = timed
        .map((/** @type {any} */ row) => row.startedAt ?? row.at)
        .filter((/** @type {any} */ value) => typeof value === "number")
      const ends = timed
        .map((/** @type {any} */ row) => row.endedAt ?? row.at ?? row.startedAt)
        .filter((/** @type {any} */ value) => typeof value === "number")
      const first = group[0]
      return {
        status: null,
        id: first.id,
        attemptID,
        title: "Attempt " + (index + 1),
        startedAt: starts.length ? Math.min(...starts) : first.startedAt,
        endedAt: ends.length ? Math.max(...ends) : first.endedAt,
      }
    },
  )
  return [
    { key: "attempts", label: "Attempts", color: "text-interactive", rows: attemptRows },
    { key: "calls", label: "Calls", color: "text-base", rows: rows.filter(isCall) },
    { key: "checks", label: "Checks", color: "status-warning", rows: rows.filter(isCheck) },
    { key: "files", label: "Files", color: "status-info", rows: rows.filter(isFile) },
    {
      key: "transitions",
      label: "Transitions",
      color: "text-weak",
      rows: rows.filter(isTransition),
    },
  ].filter((/** @type {any} */ lane) => lane.rows.length)
}

/** @param {any} view @param {any[]} rows @param {{start:number,end:number}} range @param {number} zoom @param {string|undefined} selectedID @param {Function} select @param {number} width @param {boolean} expanded @param {string} filter */
function visualTimeline(view, rows, range, zoom, selectedID, select, width, expanded, filter) {
  const lanes =
    filter === "all"
      ? timelineLanes(rows)
      : [
          {
            key: filter,
            label: titleOf(filter),
            color: filter === "errors" ? "status-danger" : "text-base",
            rows,
          },
        ]
  const duration = Math.max(1, range.end - range.start)
  const labelWidth = 94
  const plotWidth = Math.round(Math.max(130, width - 32 - labelWidth - 20) * zoom)
  const timelineWidth = labelWidth + plotWidth + 20
  const axisHeight = 26
  const laneHeight = expanded ? 40 : 23
  const markHeight = expanded ? 20 : 10
  const timelineHeight = axisHeight + lanes.length * laneHeight + 4
  const x = (/** @type {number} */ time) =>
    labelWidth + ((time - range.start) / duration) * plotWidth
  const divisions = plotWidth < 170 ? 1 : plotWidth < 300 ? 2 : 4
  const ticks = Array.from(
    { length: range.start === range.end ? 1 : divisions + 1 },
    (_, index) => {
      const elapsed = (duration * index) / divisions
      return { x: x(range.start + elapsed), label: elapsedLabel(elapsed) }
    },
  )
  /** @type {CanvasOp[]} */
  const shapes = ticks.map((tick) => ({
    kind: "line",
    from: [tick.x, axisHeight],
    to: [tick.x, timelineHeight - 4],
    color: "border-base",
    width: 1,
  }))
  for (let index = 0; index <= lanes.length; index++) {
    const y = axisHeight + index * laneHeight
    shapes.push({
      kind: "line",
      from: [labelWidth, y],
      to: [labelWidth + plotWidth, y],
      color: "border-weak",
      width: 0.5,
    })
  }
  return view.col(
    {
      key: "timeline-visual",
      w: timelineWidth,
      minW: timelineWidth,
      h: timelineHeight,
      minH: timelineHeight,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 0.5,
      radius: 6,
    },
    [
      view.canvas({
        key: "timeline-background",
        pin: { left: 0, top: 0 },
        w: timelineWidth,
        h: timelineHeight,
        viewBox: [timelineWidth, timelineHeight],
        shapes,
        label: "Trajectory timeline grid",
      }),
      view.text("Time", { ...LABEL, pin: { left: 6, top: 5 } }),
      ...ticks.map((tick, index) =>
        view.text(tick.label, {
          ...LABEL,
          key: "timeline-tick:" + index,
          mono: true,
          w: 62,
          textAlign: "center",
          noWrap: true,
          pin: {
            left: Math.min(timelineWidth - 62, Math.max(labelWidth - 18, tick.x - 31)),
            top: 5,
          },
        }),
      ),
      ...lanes.flatMap((lane, index) => {
        const top = axisHeight + laneHeight * index
        const spans = lane.rows.map((/** @type {any} */ row) => rowSpan(row, range)).filter(Boolean)
        return [
          view.text(lane.label + " · " + lane.rows.length, {
            ...LABEL,
            key: "timeline-label:" + lane.key,
            w: labelWidth - 10,
            noWrap: true,
            pin: { left: 6, top: top + (laneHeight - 16) / 2 },
          }),
          ...spans.map((/** @type {any} */ span) => {
            const left = x(span.start)
            const right = x(span.end)
            const markWidth = Math.max(5, right - left)
            return view.col({
              key: lane.key + ":mark:" + span.row.id,
              pin: {
                left: Math.min(labelWidth + plotWidth - markWidth, Math.max(labelWidth, left)),
                top: top + (laneHeight - markHeight) / 2,
              },
              w: markWidth,
              h: markHeight,
              radius: 2,
              fill: ["status-danger", "status-success"].includes(colorOf(span.row.status))
                ? colorOf(span.row.status)
                : lane.color,
              opacity: span.row.id === selectedID ? 1 : 0.85,
              border: span.row.id === selectedID ? "text-strong" : undefined,
              role: "button",
              label: rowTitle(span.row),
              help: rowTitle(span.row) + " · " + elapsedLabel(span.start - range.start),
              focusable: true,
              cursor: "pointer",
              onPress: () => select(span.row.id),
            })
          }),
        ]
      }),
    ],
  )
}

/**
 * Native trajectory presentation. The renderer intentionally consumes only the bounded page
 * returned by `nativeTrajectory`; it never infers missing transcript, timing, or tool payloads.
 * @param {any} view
 * @param {{target?: {detail?: any, scope?: TaskSession}, page?: Page, selectedID?: string, busy?: boolean, error?: string, filter?: string, cursors?: readonly string[], timelineZoom?: number, width?: number, expanded?: boolean}} state
 * @param {{back?: Function, browse?: Function, retry?: Function, previous?: Function, next?: Function, select?: Function, filter?: Function, openSession?: Function, openTask?: Function, openReview?: Function, openRadar?: Function, zoom?: Function, fit?: Function, expand?: Function, openFile?: (row: any, path: string) => void}} actions
 */
function renderTaskTrajectory(view, state, actions, /** @type {{Date: Function}} */ i18n) {
  const v = view && typeof view.col === "function" ? view : ui
  const target = state?.target
  const detail = target?.detail
  const page = state?.page
  const rows = Array.isArray(page?.rows) ? page.rows : []
  const selected = rows.find((row) => row.id === state?.selectedID)
  const filter = state?.filter || "all"
  const filteredRows = rows.filter((row) => {
    if (filter === "tools") return row.kind === "tool" || Boolean(row.tool)
    if (filter === "checks") return row.kind === "check" || row.event === "check"
    if (filter === "errors")
      return row.kind === "assistant-error" || ["failed", "error"].includes(row.status)
    return true
  })
  const selectedIndex = filteredRows.findIndex((row) => row.id === state?.selectedID)
  const scope = target?.scope
  const back = typeof actions?.back === "function" ? actions.back : undefined
  const retry = typeof actions?.retry === "function" ? actions.retry : undefined
  const previous = typeof actions?.previous === "function" ? actions.previous : undefined
  const next = typeof actions?.next === "function" ? actions.next : undefined
  const select = typeof actions?.select === "function" ? actions.select : () => {}
  const openSession = typeof actions?.openSession === "function" ? actions.openSession : () => {}
  const browse = typeof actions?.browse === "function" ? actions.browse : undefined
  const date = i18n || {
    Date: (/** @type {number} */ value) => new Date(value).toLocaleTimeString(),
  }
  const range = timelineRange(rows)
  const timelineZoom = Math.max(1, Math.min(4, state?.timelineZoom || 1))
  if (!target || !detail || !scope)
    return v.text("Open a task from Tasks to inspect its trajectory.", LABEL)
  return v.col(
    {
      key: "trajectory",
      w: "full",
      h: "full",
      minH: 0,
      minW: 0,
      gap: 8,
      px: 16,
      py: 10,
      scrollY: true,
      shrink: true,
    },
    [
      v.row({ ...ROW, key: "trajectory-header", wrap: true }, [
        v.text(detail.reference || "Task", {
          size: 13,
          weight: "medium",
          color: "text-strong",
          grow: 1,
          shrink: true,
        }),
        v.text(titleOf(currentState(detail)), {
          size: 12,
          weight: "semibold",
          color: colorOf(currentState(detail)),
        }),
        browse
          ? v.button({
              text: "Choose task",
              size: "small",
              variant: "ghost",
              onPress: () => browse(),
            })
          : null,
        actions.openTask
          ? v.button({
              text: "Open task",
              size: "small",
              variant: "ghost",
              onPress: () => actions.openTask?.(scope, detail),
            })
          : null,
        actions.openReview
          ? v.button({
              text: "Changes",
              size: "small",
              variant: "ghost",
              onPress: () => actions.openReview?.(scope, detail),
            })
          : null,
        actions.openRadar
          ? v.button({
              text: "Radar",
              size: "small",
              variant: "ghost",
              onPress: () => actions.openRadar?.(scope, detail),
            })
          : null,
        back
          ? v.button({
              text: "Tasks",
              label: "Back to Tasks",
              size: "small",
              variant: "ghost",
              onPress: () => back(),
            })
          : null,
      ]),
      v.text(detail.task?.proposal?.objective || "Task trajectory", {
        size: 13,
        lineHeight: 16,
        weight: "medium",
        wrap: true,
        shrink: true,
      }),
      v.row({ ...ROW, key: "trajectory-summary", wrap: true }, [
        v.text(
          page ? rows.length + " / " + page.total + " events" : "Loading recorded events…",
          LABEL,
        ),
        range
          ? v.text(elapsedLabel(range.end - range.start).slice(1) + " span", {
              ...LABEL,
              help: "Time between the first and last events on this page",
            })
          : null,
        scope.id
          ? v.text(scope.id, {
              ...LABEL,
              mono: true,
              minW: 0,
              grow: 1,
              wrap: false,
              truncate: true,
              help: scope.id,
              textAlign: "end",
            })
          : null,
        state?.busy && page ? v.text("Updating…", { ...LABEL, color: "status-info" }) : null,
      ]),
      !state.expanded ? attemptSummary(detail, state.width ?? 480) : null,
      state?.error
        ? v.col({ ...CARD, key: "trajectory-error" }, [
            v.text("Trajectory could not be read", {
              ...BODY,
              weight: "semibold",
              color: "status-danger",
            }),
            v.text(state.error, LABEL),
            retry
              ? v.button({
                  text: "Retry",
                  variant: "outline",
                  size: "small",
                  onPress: () => retry(),
                })
              : null,
          ])
        : null,
      !page && state?.busy
        ? v.col({ key: "trajectory-loading", w: "full", minH: 100, gap: 8, center: true }, [
            v.loader({}),
            v.text("Loading trajectory…", LABEL),
          ])
        : null,
      page && !rows.length && !state?.busy
        ? v.col({ ...CARD, key: "trajectory-empty" }, [
            v.text("No recorded events yet.", { ...BODY, weight: "semibold" }),
            v.text("The runtime will show activity here when it records it.", LABEL),
          ])
        : null,
      rows.length
        ? v.col(
            {
              key: "trajectory-timeline",
              w: "full",
              minH: state.expanded ? 290 : selected ? 270 : 345,
              grow: 1,
              gap: 8,
              shrink: true,
            },
            [
              v.row({ ...ROW, key: "timeline-toolbar", gap: 2, wrap: true }, [
                v.text("Activity", { ...LABEL, size: 12, grow: 1 }),
                v.button({
                  key: "timeline-zoom-out",
                  text: "−",
                  size: "small",
                  variant: "ghost",
                  disabled: timelineZoom <= 1,
                  label: "Zoom out timeline",
                  onPress: () => actions.zoom?.(-1),
                }),
                v.button({
                  key: "timeline-zoom-in",
                  text: "+",
                  size: "small",
                  variant: "ghost",
                  disabled: timelineZoom >= 4,
                  label: "Zoom in timeline",
                  onPress: () => actions.zoom?.(1),
                }),
                v.button({
                  key: "timeline-fit",
                  text: "Fit",
                  size: "small",
                  variant: "ghost",
                  disabled: timelineZoom <= 1,
                  onPress: () => actions.fit?.(),
                }),
                v.button({
                  key: "timeline-expand",
                  text: state.expanded ? "Show events" : "Expand",
                  size: "small",
                  variant: "ghost",
                  onPress: () => actions.expand?.(),
                }),
              ]),
              !filteredRows.length
                ? null
                : range
                  ? v.col(
                      {
                        key: "timeline-visual-scroll",
                        w: "full",
                        minW: 0,
                        maxH: 250,
                        scrollX: true,
                        dragAxis: "x",
                      },
                      [
                        visualTimeline(
                          v,
                          filteredRows,
                          range,
                          timelineZoom,
                          state?.selectedID,
                          select,
                          state.width ?? 480,
                          Boolean(state.expanded),
                          filter,
                        ),
                      ],
                    )
                  : v.text(
                      "Recorded events do not include timing data for a visual timeline.",
                      LABEL,
                    ),
              v.row({ ...ROW, gap: 2, wrap: true }, [
                v.text("Events", { ...LABEL, size: 12, grow: 1 }),
                ...["all", "tools", "checks", "errors"].map((value) =>
                  v.row(
                    {
                      key: "filter:" + value,
                      label: titleOf(value),
                      role: "button",
                      focusable: true,
                      cursor: "pointer",
                      px: 5,
                      h: 22,
                      align: "center",
                      radius: 4,
                      hover: "surface-hover",
                      fill: filter === value ? "surface-2" : undefined,
                      onPress: () => actions.filter?.(value),
                    },
                    [
                      v.text(titleOf(value), {
                        size: 11,
                        color: filter === value ? "text-strong" : "text-weak",
                      }),
                    ],
                  ),
                ),
                v.button({
                  key: "timeline-previous-event",
                  text: "‹",
                  size: "small",
                  variant: "ghost",
                  label: "Previous event",
                  disabled: selectedIndex <= 0,
                  onPress: () => selectedIndex > 0 && select(filteredRows[selectedIndex - 1].id),
                }),
                v.button({
                  key: "timeline-next-event",
                  text: "›",
                  size: "small",
                  variant: "ghost",
                  label: "Next event",
                  disabled: selectedIndex < 0 || selectedIndex >= filteredRows.length - 1,
                  onPress: () =>
                    selectedIndex >= 0 &&
                    selectedIndex < filteredRows.length - 1 &&
                    select(filteredRows[selectedIndex + 1].id),
                }),
              ]),
              state.expanded
                ? null
                : filteredRows.length
                  ? v.col(
                      {
                        key: "trajectory-events-scroll",
                        w: "full",
                        grow: 1,
                        minH: 0,
                        shrink: true,
                        clip: true,
                        scrollY: true,
                      },
                      [
                        v.listbox(
                          {
                            key: "trajectory-events",
                            label: "Trajectory events",
                            w: "full",
                            minH: 0,
                            gap: 0,
                            border: "border-weak",
                            borderWidth: 0.5,
                            radius: 6,
                          },
                          filteredRows.map(
                            /** @param {any} row */ (row) =>
                              eventOption(
                                row,
                                target,
                                {
                                  ...actions,
                                  start: range?.start,
                                  selectedID: state?.selectedID,
                                  select,
                                  openSession,
                                },
                                date,
                              ),
                          ),
                        ),
                      ],
                    )
                  : v.text("No events match this filter.", LABEL),
            ],
          )
        : null,
      inspector(selected, date, actions.openFile),

      page && (state?.cursors?.length || page.next)
        ? v.row({ ...ROW, key: "trajectory-pages", wrap: true }, [
            v.button({
              text: "Previous",
              variant: "ghost",
              size: "small",
              disabled: Boolean(state?.busy) || !state?.cursors?.length,
              onPress: () => previous?.(),
            }),
            v.text("Page " + stringOf((state?.cursors?.length || 0) + 1), LABEL),
            v.button({
              text: "Next",
              variant: "ghost",
              size: "small",
              disabled: Boolean(state?.busy) || !page.next,
              onPress: () => next?.(),
            }),
          ])
        : null,
    ],
  )
}

/**
 * The standalone Trajectory landing view. The original panel lets a user choose a session or
 * project scope and then a task before drawing the timeline; keeping this separate from the
 * selected-task renderer makes the handoff from Tasks cheap and preserves that entry path.
 * @param {any} view
 * @param {{items?: Array<any>, loading?: boolean, error?: string, scope?: string, filter?: string}} state
 * @param {{scope?: Function, filter?: Function, select?: Function, refresh?: Function}} actions
 */
function renderTrajectoryBrowser(view, state, actions) {
  const v = view && typeof view.col === "function" ? view : ui
  const items = Array.isArray(state?.items) ? state.items : []
  const scope = state?.scope || "session"
  const filter = state?.filter || "all"
  const shown = items.filter(
    (item) => filter === "all" || item.status === filter || item.recordedState === filter,
  )
  const refresh = typeof actions?.refresh === "function" ? actions.refresh : () => {}
  const select = typeof actions?.select === "function" ? actions.select : () => {}
  return v.col(
    {
      key: "trajectory-browser",
      w: "full",
      h: "full",
      minH: 0,
      minW: 0,
      gap: 8,
      px: 16,
      py: 10,
      scrollY: true,
      shrink: true,
    },
    [
      v.row({ ...ROW, key: "browser-header", wrap: true }, [
        v.text("Trajectory", { size: metrics.title, weight: "semibold", grow: 1 }),
        v.button({
          text: "Refresh",
          size: "small",
          variant: "ghost",
          disabled: state?.loading,
          onPress: refresh,
        }),
      ]),
      v.row({ ...ROW, key: "browser-scope", wrap: true }, [
        v.text("Scope", LABEL),
        ...["session", "project"].map((value) =>
          v.button({
            key: "scope:" + value,
            text: value === "session" ? "This session" : "Project",
            size: "small",
            variant: scope === value ? "outline" : "ghost",
            pressed: scope === value,
            onPress: () => actions.scope?.(value),
          }),
        ),
        v.text("State", { ...LABEL, ml: 8 }),
        ...["all", "open", "running", "accepted", "integrated", "failed"].map((value) =>
          v.button({
            key: "state:" + value,
            text: titleOf(value),
            size: "small",
            variant: filter === value ? "outline" : "ghost",
            pressed: filter === value,
            onPress: () => actions.filter?.(value),
          }),
        ),
      ]),
      state?.error
        ? v.col({ ...CARD, key: "browser-error" }, [
            v.text("Tasks could not be loaded", {
              ...BODY,
              weight: "semibold",
              color: "status-danger",
            }),
            v.text(state.error, LABEL),
            v.button({ text: "Retry", variant: "outline", size: "small", onPress: refresh }),
          ])
        : null,
      state?.loading && !items.length
        ? v.col({ key: "browser-loading", minH: 100, center: true, gap: 8 }, [
            v.loader({}),
            v.text("Loading tasks…", LABEL),
          ])
        : null,
      !state?.loading && !state?.error && !shown.length
        ? v.col({ ...CARD, key: "browser-empty" }, [
            v.text("No tasks in this view.", { ...BODY, weight: "semibold" }),
            v.text("Choose another scope or state to inspect a trajectory.", LABEL),
          ])
        : null,
      shown.length
        ? v.listbox(
            {
              key: "browser-tasks",
              label: "Tasks with trajectories",
              w: "full",
              h: "full",
              minH: 0,
              shrink: true,
              gap: 4,
            },
            shown.map(
              /** @param {any} item */ (item) =>
                v.option(
                  {
                    key: "task:" + item.taskID,
                    label: [item.reference, item.title || item.objective]
                      .filter(Boolean)
                      .join(" · "),
                    onPress: () => select(item),
                    direction: "row",
                    w: "full",
                    minW: 0,
                    px: 10,
                    py: 9,
                    gap: 10,
                    radius: 6,
                    align: "start",
                    hover: "surface-hover",
                    hoverTransition: "instant",
                  },
                  [
                    v.col({ grow: 1, minW: 0, gap: 3 }, [
                      item.reference
                        ? v.text(item.reference, { size: 11, mono: true, color: "text-weak" })
                        : null,
                      v.text(item.title || item.objective || "Untitled task", {
                        ...BODY,
                        weight: "semibold",
                      }),
                    ]),
                    v.text(titleOf(item.status || item.recordedState), {
                      size: 11,
                      color: colorOf(item.status || item.recordedState),
                      shrink: true,
                    }),
                  ],
                ),
            ),
          )
        : null,
    ],
  )
}

/** @typedef {{openTask?: Function, openReview?: Function, openRadar?: Function}} TrajectoryOptions */
/** @param {WindowContext} ctx @param {(scope: TaskSession, method: string, input: object) => Promise<any>} rpc @param {TrajectoryOptions=} options */
function registerTaskTrajectory(ctx, rpc, options = {}) {
  const { Layout, Tabs, I18n, Sessions, Server, Workspace } = ctx.services
  const changed = ctx.CreateSignal()
  /** @type {{scope: TaskSession, detail: FoundTask} | undefined} */
  let target
  /** @type {Page | undefined} */
  let page
  /** @type {string[]} */
  let cursors = []
  let selectedID = ""
  let filter = "all"
  let timelineZoom = 1
  let expanded = false
  /** @type {Array<any>} */
  let browseItems = []
  let browseScope = "session"
  let browseFilter = "all"
  let browseLoading = false
  let browseError = ""
  let browseRequest = 0
  let busy = false
  let error = ""
  let request = 0
  let refreshQueued = false

  /** @param {string[]} windows */
  async function read(windows) {
    const current = target
    if (!current) return
    const revision = ++request
    const cursor = windows.at(-1)
    busy = true
    error = ""
    changed.Fire()
    try {
      const data = await rpc(current.scope, "nativeTrajectory", {
        taskID: current.detail.task.id,
        sessionID: current.scope.id,
        ...(cursor ? { cursor } : {}),
      })
      if (revision === request && !task.signal.aborted) {
        page = data
        cursors = windows
        if (selectedID && !data.rows.some(/** @param {any} row */ (row) => row.id === selectedID))
          selectedID = ""
      }
    } catch (cause) {
      if (revision === request && !task.signal.aborted)
        error = cause instanceof Error ? cause.message : String(cause)
    } finally {
      if (revision === request && !task.signal.aborted) {
        busy = false
        changed.Fire()
      }
    }
  }

  function refresh() {
    if (!target || busy || refreshQueued) return
    refreshQueued = true
    task.defer(() => {
      refreshQueued = false
      if (target && !busy) void read(cursors)
    })
  }

  function browseSession() {
    const session = Sessions.Routed()
    return session?.id
      ? { id: session.id, server: session.serverId, directory: session.directory }
      : undefined
  }

  async function readBrowser() {
    const scope = browseSession()
    if (!scope) return
    const revision = ++browseRequest
    browseLoading = true
    browseError = ""
    changed.Fire()
    try {
      const data = await rpc(scope, "nativeList", {
        sessionID: scope.id,
        includeCompleted: true,
        scope: browseScope,
        ...(browseFilter === "all" ? {} : { state: browseFilter }),
        limit: 100,
        search: "",
      })
      if (revision === browseRequest && !task.signal.aborted) browseItems = data.items || []
    } catch (cause) {
      if (revision === browseRequest && !task.signal.aborted)
        browseError = cause instanceof Error ? cause.message : String(cause)
    } finally {
      if (revision === browseRequest && !task.signal.aborted) {
        browseLoading = false
        changed.Fire()
      }
    }
  }

  /** @param {any} item */
  async function selectBrowserTask(item) {
    const scope = browseSession()
    if (!scope || !item?.taskID) return
    const revision = ++browseRequest
    browseLoading = true
    browseError = ""
    changed.Fire()
    try {
      const detail = await rpc(scope, "nativeDetail", { sessionID: scope.id, taskID: item.taskID })
      if (revision !== browseRequest || task.signal.aborted || detail?.status !== "found") return
      target = { scope, detail }
      page = undefined
      cursors = []
      selectedID = ""
      filter = "all"
      timelineZoom = 1
      expanded = false
      browseItems = []
      Layout.OpenPanel("trajectory", { sessionId: scope.id })
      void read([])
    } catch (cause) {
      if (revision === browseRequest && !task.signal.aborted)
        browseError = cause instanceof Error ? cause.message : String(cause)
    } finally {
      if (revision === browseRequest && !task.signal.aborted) {
        browseLoading = false
        changed.Fire()
      }
    }
  }

  function browseSelected() {
    const session = Sessions.Routed()
    if (!session?.id) return
    request++
    target = undefined
    page = undefined
    selectedID = ""
    error = ""
    changed.Fire()
    Layout.OpenPanel("trajectory", { sessionId: session.id })
    if (!browseItems.length && !browseLoading) void readBrowser()
  }

  /** @param {TaskSession} scope @param {any} detail */
  function openTask(scope, detail) {
    if (options.openTask && detail?.task?.id) options.openTask(scope, detail.task.id)
  }

  /** @param {TaskSession} scope @param {any} detail */
  function openReview(scope, detail) {
    if (!options.openReview || !detail?.task?.id) return
    const review = detail.attempts?.some((/** @type {any} */ attempt) => attempt.artifact)
      ? undefined
      : detail.integrationReviews?.at(-1)
    options.openReview(scope, {
      projectDirectory: detail.task.provenance.projectDirectory,
      taskID: detail.task.id,
      reference: detail.reference,
      request: review ? { mode: "plan", planID: review.identity.planID } : { mode: "attempt" },
      ...(review ? { pinned: true } : {}),
    })
  }

  /** @param {TaskSession} scope @param {any} detail */
  function openRadar(scope, detail) {
    if (options.openRadar && detail?.task?.id) options.openRadar(scope, detail.task.id)
  }

  Server.OnEvent("rpc.lazers.tasks.changed").Connect((event) => {
    if (
      !target ||
      event.type !== "rpc.lazers.tasks.changed" ||
      event.serverId !== target.scope.server
    )
      return
    refresh()
  })

  ctx.AddPanel({
    id: "trajectory",
    title: "Trajectory",
    description: "",
    order: 1003,
    icon: "branch",
    launcher: true,
    enabled: (sessionID) => {
      changed.Version()
      return target?.scope.id === sessionID || Sessions.Routed()?.id === sessionID
    },
    onFocus: (props) => {
      if (target?.scope.id === props.sessionId) return
      if (!browseItems.length && !browseLoading) void readBrowser()
    },
    mobile: { title: "Trajectory", kind: "drawer", order: 11, icon: "branch" },
    onClose: (props) => {
      if (target?.scope.id !== props.sessionId) return
      request++
      busy = false
    },
    render: (view, props) =>
      view.Memo("task-trajectory:" + props.sessionId, changed.Version() + ":" + props.width, () => {
        if (
          !target ||
          target.scope.id !== props.sessionId ||
          target.scope.server !== Sessions.Routed()?.serverId
        ) {
          if (props.active && !browseItems.length && !browseLoading)
            task.defer(() => void readBrowser())
          return renderTrajectoryBrowser(
            view,
            {
              items: browseItems,
              loading: browseLoading,
              error: browseError,
              scope: browseScope,
              filter: browseFilter,
            },
            {
              scope: (/** @type {string} */ value) => {
                browseScope = value
                browseItems = []
                void readBrowser()
              },
              filter: (/** @type {string} */ value) => {
                browseFilter = value
                browseItems = []
                void readBrowser()
              },
              select: (/** @type {any} */ item) => void selectBrowserTask(item),
              refresh: () => void readBrowser(),
            },
          )
        }
        const active = target
        return renderTaskTrajectory(
          view,
          {
            target: active,
            page,
            selectedID,
            busy,
            error,
            filter,
            cursors,
            timelineZoom,
            expanded,
            width: props.width,
          },
          {
            back: () => Layout.OpenPanel("tasks", { sessionId: active.scope.id }),
            browse: browseSelected,
            openTask: options.openTask ? openTask : undefined,
            openReview: options.openReview ? openReview : undefined,
            openRadar: options.openRadar ? openRadar : undefined,
            retry: () => void read(cursors),
            previous: () => void read(cursors.slice(0, -1)),
            next: () => page?.next && void read([...cursors, page.next]),
            select: (/** @type {string} */ id) => {
              selectedID = selectedID === id ? "" : id
              changed.Fire()
            },
            filter: (/** @type {string} */ value) => {
              filter = value
              selectedID = ""
              changed.Fire()
            },
            zoom: (/** @type {number} */ direction) => {
              timelineZoom = Math.max(1, Math.min(4, timelineZoom + direction * 0.5))
              changed.Fire()
            },
            fit: () => {
              timelineZoom = 1
              changed.Fire()
            },
            expand: () => {
              expanded = !expanded
              changed.Fire()
            },
            openFile: (row, path) => {
              const session = row.sessionID && Sessions.Get(row.sessionID, active.scope.server)
              const relative = session && Workspace.Relative(path, session.directory)
              if (session && relative && relative !== ".." && !relative.startsWith("../")) {
                Tabs.Open({
                  server: active.scope.server,
                  sessionId: session.id,
                  directory: session.directory,
                })
                Workspace.OpenFile(session.id, relative, { preview: true })
              }
            },
            openSession: (/** @type {string} */ id, /** @type {string} */ server) =>
              Tabs.Open({ server, sessionId: id }),
          },
          I18n,
        )
      }),
  })

  /** @param {TaskSession} scope @param {FoundTask} detail */
  return function open(scope, detail) {
    target = { scope, detail }
    page = undefined
    cursors = []
    selectedID = ""
    filter = "all"
    timelineZoom = 1
    expanded = false
    error = ""
    changed.Fire()
    Layout.OpenPanel("trajectory", { sessionId: scope.id })
    return read([])
  }
}

module.exports = { registerTaskTrajectory, renderTaskTrajectory }
