// @ts-check

const ui = require("@opencode/ui")
const kit = require("./radar-kit")
const metrics = require("./ui-metrics").radar
const { windows } = require("./radar-sources")

/**
 * The details pane of Monitor and Map (`RadarMonitorView`, `src/radar/monitor-view.tsx`): one
 * header line saying what is selected, and under it the selected worker's first screen or a Map
 * group's facts.
 *
 * ```
 * [glyph] Running [Concern] LZ-99 · Implementer · title        Open task  Trajectory  ⋯
 * Last call  Read  src/runner/runtime.ts  [idle 1d 20h]
 * Started | Runtime | Calls | Model
 * Activity   ▍▍ ▍▍▍  ▍ ▍▍    ▍       (one tick per tool call, quiet stretches hatched)
 * Recent calls   Tool  Target  Duration  Time
 * ▸ Calls · 27   ▸ Files · 5   ▸ Messages · 12   ▸ Identifiers
 * ```
 */

/** @typedef {import("@opencode/ui").Color} Color */
/** @typedef {UiNode | null | undefined | false} Child */

/** @param {any} state @param {any} session */
const sessionHeading = (state, session) => {
  const title = state.models.sessionTaskTitle(session)
  return `${state.models.sessionRole(session).label}${title ? ` · ${title}` : ""}`
}

/** @param {string} word */
const capitalize = (word) => (word ? word[0].toUpperCase() + word.slice(1) : word)

/**
 * The colour of the state word and its glyph: the kit hue of the state's tone, the interactive hue
 * while running or checking, else body text. Offline and reconnecting mute it.
 * @param {any} state @param {any} session @returns {Color}
 */
function stateHue(state, session) {
  if (state.muted) return "text-weak"
  const tone = state.stateOf(session).tone
  if (tone && tone !== "neutral") return kit.toneColor(tone)
  const own = state.models.sessionTone(session)
  return own === "running" || own === "checking" ? "text-interactive" : "text-base"
}

/**
 * One line saying what is selected; it is also the collapsed pane. Null when nothing is.
 * @param {any} state @returns {Child[] | null}
 */
function renderPaneHeader(state) {
  const m = state.models
  const session = state.paneSession
  if (session) {
    const view = state.stateOf(session)
    const signals = state.signalsOf(session)
    const hue = stateHue(state, session)
    const icon = view.task
      ? view.task.icon
      : session.isCurrentArchitect === true
        ? m.sessionRole(session).icon
        : m.sessionGlyph(session)
    const heading = sessionHeading(state, session)
    return [
      ui.row({ key: "radar-pane-state", gap: 8, align: "center" }, [
        kit.glyph(icon, hue),
        ui.text(capitalize(view.word), { size: metrics.body, color: hue, noWrap: true }),
        signals.concern
          ? kit.label("Concern", "warning", `Concern: ${signals.concern.line}`)
          : null,
        signals.takeover
          ? kit.label("Takeover", "interactive", "The Architect is finishing this task itself")
          : null,
        session.assignment?.taskReference
          ? ui.text(session.assignment.taskReference, {
              size: 12,
              mono: true,
              color: "text-weak",
              noWrap: true,
            })
          : null,
      ]),
      ui.text("· " + heading, {
        key: "radar-pane-title",
        grow: 1,
        w: 0,
        minW: 0,
        shrink: true,
        size: 12.5,
        color: "text-base",
        noWrap: true,
        truncate: true,
        help: heading,
      }),
    ]
  }
  const node = state.paneNode
  if (node)
    return [
      ui.text(node.title, {
        key: "radar-pane-node",
        size: 12.5,
        weight: "semibold",
        color: "text-strong",
        noWrap: true,
      }),
      node.sub
        ? ui.text("· " + node.sub, {
            key: "radar-pane-title",
            grow: 1,
            w: 0,
            minW: 0,
            shrink: true,
            size: 12.5,
            color: "text-base",
            noWrap: true,
            truncate: true,
            help: node.sub,
          })
        : null,
    ]
  return null
}

/**
 * Open task and Trajectory are plain text buttons; Open worker lives in the ⋯ menu.
 * @param {any} state @returns {Child[]}
 */
function renderPaneActions(state) {
  const session = state.paneSession
  if (!session) return []
  const assignment = session.assignment
  const compact = state.bodyWidth < 480
  const px = compact ? 4 : undefined
  return [
    assignment && state.onOpenTask
      ? kit.textButton({
          key: "radar-open-task",
          text: compact ? "Task" : "Open task",
          label: "Open task",
          px,
          color: "text-interactive",
          onPress: () => state.onOpenTask(assignment.taskID),
        })
      : null,
    assignment && state.onOpenTrajectory
      ? kit.textButton({
          key: "radar-open-trajectory",
          text: "Trajectory",
          px,
          color: "text-interactive",
          onPress: () => state.onOpenTrajectory(assignment.taskID),
        })
      : null,
    assignment && state.onOpenReview
      ? kit.textButton({
          key: "radar-open-review",
          text: compact ? "Changes" : "Open changes",
          label: "Open changes",
          px,
          color: "text-interactive",
          onPress: () => state.onOpenReview(assignment),
        })
      : null,
    state.onOpenWorker
      ? kit.moreButton({
          key: "radar-session-actions",
          label: "Session actions",
          onPress: () => state.onSessionMenu(session),
        })
      : null,
  ]
}

/**
 * One call row: tool, target, duration, time. Target is never blank.
 * @param {any} state @param {any} line
 */
function callCells(state, line) {
  const m = state.models
  const target = m.callTarget(line)
  return {
    key: "recent:" + line.id,
    onPress: () => state.onSelectLine(line),
    help: target,
    cells: [
      kit.cellText(m.toolName(line.tool)),
      kit.cellText(line.status === "failed" ? (line.error ?? target) : target, {
        mono: true,
        color: line.status === "failed" ? "status-danger" : "text-base",
      }),
      kit.cellText(state.callElapsed(line)),
      kit.cellText(state.clock(line.startedAt)),
    ],
  }
}

/** A requested or touched path. @param {string} key @param {string} path */
function pathRow(key, path) {
  return ui.row({ key, w: "full", minW: 0, gap: 8, align: "center" }, [
    ui.icon("file-document", { size: 16, color: "icon-weak" }),
    ui.text(path, {
      grow: 1,
      w: 0,
      minW: 0,
      shrink: true,
      size: 12.5,
      mono: true,
      color: "text-base",
      wrap: true,
    }),
  ])
}

/**
 * The selected call's detail, inline under its row.
 * @param {any} state @param {any} line
 */
function callDetail(state, line) {
  const paths = line.record?.fileTargets?.paths ?? []
  const started = state.clockSeconds(line.startedAt)
  const ended = line.endedAt !== null ? state.clockSeconds(line.endedAt) : ""
  /** @param {string} name @param {string} value */
  const fact = (name, value) =>
    ui.row({ key: "fact:" + name, gap: 5, align: "center" }, [
      ui.text(name, { size: 13, color: "text-weak", noWrap: true }),
      ui.text(value, { size: 13, color: "text-strong", noWrap: true }),
    ])
  return ui.col({ key: "radar-call-detail", w: "full", minW: 0, pl: 24, pt: 4, pb: 8, gap: 4 }, [
    paths.length > 0
      ? ui.col(
          { key: "paths", role: "list", label: "Requested files", w: "full", minW: 0, gap: 4 },
          paths.map((/** @type {string} */ path) => pathRow("path:" + path, path)),
        )
      : null,
    line.error
      ? ui.text(line.error, {
          key: "error",
          size: 12.5,
          lineHeight: 19,
          color: "status-danger",
          wrap: true,
          shrink: true,
        })
      : null,
    line.record?.result
      ? ui.text(line.record.result, {
          key: "result",
          size: 12.5,
          lineHeight: 19,
          color: "text-base",
          wrap: true,
          shrink: true,
        })
      : null,
    started || ended
      ? ui.row({ key: "facts", w: "full", minW: 0, gap: 18, wrap: true, align: "center" }, [
          started ? fact("started", started) : null,
          ended ? fact("ended", ended) : null,
        ])
      : null,
  ])
}

/**
 * The Calls disclosure: the live read's earlier calls, then the attempt's older ones, drawn as
 * the rows of the stream's window inside a list as long as every older call.
 * @param {any} state
 */
function callsDisclosure(state) {
  const m = state.models
  const earlier = state.calls.earlier
  const older = state.older
  const olderTotal = older?.total ?? 0
  const count = earlier.length + olderTotal
  const rowHeight = 28
  /** @param {any} row */
  const olderTarget = (row) => {
    const targets = row.file_targets_json
    return (
      row.error ??
      (targets?.coverage === "observed" && Array.isArray(targets.paths) && targets.paths.length > 0
        ? targets.paths.join(", ")
        : (row.status ?? "—"))
    )
  }
  return kit.disclosure({
    key: "radar-disclosure:calls",
    label: "Calls",
    count,
    when: count > 0,
    open: state.expanded.has("calls"),
    onToggle: () => state.onToggle("calls"),
    content: () => [
      kit.rows({
        key: "radar-earlier-calls",
        columns: [64, "fill", 56, 64],
        header: ["Tool", "Target", "Duration", "Time"],
        items: earlier,
        label: "Earlier calls",
        row: (line) => callCells(state, line),
      }),
      older?.error ? kit.note("radar-older-error", "Couldn't load history.") : null,
      older && olderTotal > 0
        ? ui.col(
            { key: "radar-older-calls", role: "list", label: "Older calls", w: "full", minW: 0 },
            [
              ui.row({ w: "full", minW: 0, minH: 26, gap: 12, align: "center" }, [
                ui.text("Tool", { w: 64, size: 12, color: "text-weak", noWrap: true }),
                ui.text("Target", { grow: 1, w: 0, size: 12, color: "text-weak", noWrap: true }),
                ui.text("Time", { w: 64, size: 12, color: "text-weak", noWrap: true }),
              ]),
              ui.divider(),
              ui.virtualList({
                key: "radar-older-list",
                count: olderTotal,
                estimatedRowHeight: rowHeight,
                h: Math.min(olderTotal, windows.historyRows) * rowHeight,
                w: "full",
                version: state.olderVersion,
                onVisibleRows: (/** @type {UiEvent} */ event) =>
                  state.onOlderRows(event.first ?? 0),
                renderRow: (/** @type {number} */ index) => {
                  const row = older.rows[index - older.start]
                  return ui.row(
                    { w: "full", minW: 0, h: rowHeight, gap: 12, align: "center" },
                    row
                      ? [
                          ui.row({ w: 64, minW: 0 }, [kit.cellText(m.toolName(row.tool ?? ""))]),
                          ui.row({ grow: 1, w: 0, minW: 0 }, [
                            kit.cellText(olderTarget(row), {
                              mono: true,
                              color: row.status === "failed" ? "status-danger" : "text-base",
                              help: olderTarget(row),
                            }),
                          ]),
                          ui.row({ w: 64, minW: 0 }, [kit.cellText(state.clock(row.at))]),
                        ]
                      : [],
                  )
                },
              }),
            ],
          )
        : null,
    ],
  })
}

/**
 * The selected worker's first screen.
 * @param {any} state @param {any} session @returns {Child[]}
 */
function sessionBody(state, session) {
  const m = state.models
  const signals = state.signalsOf(session)
  const last = state.lastCall
  const lane = state.lane
  const recent = state.calls.recent
  const selected = state.selectedLine
  const files = state.sessionFiles
  const messages = state.sessionMessages
  const reviewable = session.assignment && state.onOpenReview
  return [
    signals.concern
      ? kit.callout({
          key: "radar-concern",
          icon: "circle-exclamation",
          tone: "neutral",
          text: signals.concern.line,
          children: signals.concern.recommendation
            ? [kit.note("radar-concern-next", signals.concern.recommendation)]
            : [],
        })
      : null,
    last
      ? ui.row(
          { key: "radar-last-call", w: "full", minW: 0, gap: 8, wrap: true, align: "center" },
          [
            ui.text("Last call", { size: metrics.lastCallLabel, color: "text-weak", noWrap: true }),
            ui.text(m.toolName(last.tool), {
              size: metrics.lastCall,
              weight: "semibold",
              color: "text-strong",
              noWrap: true,
            }),
            ui.text(m.callTarget(last), {
              size: metrics.lastCall,
              mono: true,
              color: "text-base",
              noWrap: true,
              truncate: true,
              shrink: true,
              help: m.callTarget(last),
            }),
            state.idleText
              ? kit.label(state.idleText, m.isHeldWorker(session) ? "warning" : "neutral")
              : null,
          ],
        )
      : null,
    kit.statRow(state.stats),
    lane
      ? kit.section("radar-activity", "Activity", [
          kit.activityLane({
            key: "radar-lane",
            label: "Tool calls of the latest attempt",
            segments: m.laneLayout({ ...lane, selectedId: selected?.id }),
            width: state.bodyWidth,
            ink: state.tools,
            clock: (/** @type {number} */ offset) => state.clock(lane.originAt + offset),
          }),
        ])
      : null,
    recent.length > 0
      ? kit.section("radar-recent", "Recent calls", [
          kit.rows({
            key: "radar-recent-calls",
            columns: [64, "fill", 56, 64],
            header: ["Tool", "Target", "Duration", "Time"],
            items: recent,
            label: "Recent calls",
            row: (line) => callCells(state, line),
          }),
          selected ? callDetail(state, selected) : null,
        ])
      : null,
    ui.col({ key: "radar-disclosures", w: "full", minW: 0 }, [
      ui.divider(),
      callsDisclosure(state),
      kit.disclosure({
        key: "radar-disclosure:files",
        label: "Files",
        count: files.length,
        open: state.expanded.has("files"),
        onToggle: () => state.onToggle("files"),
        content: () => [
          ui.col(
            { key: "radar-files", role: "list", label: "Files", w: "full", minW: 0, gap: 4 },
            files.map((/** @type {string} */ path) =>
              reviewable
                ? ui.row(
                    {
                      key: "file:" + path,
                      role: "button",
                      label: `Open ${path} in Changes for the selected attempt`,
                      help: `Open ${path} in Changes for the selected attempt`,
                      focusable: true,
                      cursor: "pointer",
                      w: "full",
                      minW: 0,
                      hoverGroup: true,
                      // Preserve the clicked path for the Changes panel. Radar's lifecycle
                      // wrapper forwards this as review.request.file.
                      onPress: () =>
                        state.onOpenReview({ ...session.assignment, reviewFile: path }),
                    },
                    [pathRow("file-row:" + path, path)],
                  )
                : pathRow("file:" + path, path),
            ),
          ),
        ],
      }),
      kit.disclosure({
        key: "radar-disclosure:messages",
        label: "Messages",
        count: messages.length,
        open: state.expanded.has("messages"),
        onToggle: () => state.onToggle("messages"),
        content: () => [
          session.phasesLoading
            ? ui.text("This session's model steps are still being read.", {
                key: "radar-reading",
                size: 12.5,
                lineHeight: 19,
                color: "text-base",
                wrap: true,
                shrink: true,
                pt: 6,
                pb: 12,
              })
            : null,
          ui.col(
            { key: "radar-messages", role: "list", label: "Messages", w: "full", minW: 0 },
            messages.flatMap((/** @type {any} */ item) => {
              const owner = state.sessionByID.get(item.sessionID)
              const reference = owner?.assignment?.taskReference
              const subject = owner
                ? `${m.sessionRole(owner).label}${reference ? ` · ${reference}` : ""}`
                : "Session"
              return [
                ui.row(
                  {
                    key: "message:" + item.id,
                    w: "full",
                    minW: 0,
                    minH: metrics.messageHeight,
                    gap: 8,
                    align: "center",
                  },
                  [
                    ui.row({ w: 16, h: 16, center: true }, [
                      ui.icon(m.flowIcon(item), { size: 16, color: "text-weak" }),
                    ]),
                    ui.row({ grow: 1, w: 0, minW: 0, gap: 4, align: "center" }, [
                      ui.text(subject, { size: 12.5, color: "text-weak", noWrap: true }),
                      ui.text(m.flowPhase(item, state.live).label, {
                        size: 12.5,
                        color: "text-base",
                        noWrap: true,
                        truncate: true,
                        shrink: true,
                      }),
                    ]),
                    ui.text(state.clockSeconds(item.observedAt), {
                      size: 11,
                      mono: true,
                      tabular: true,
                      color: "text-weak",
                      noWrap: true,
                    }),
                  ],
                ),
                ui.divider({ key: "message-rule:" + item.id }),
              ]
            }),
          ),
        ],
      }),
      kit.disclosure({
        key: "radar-disclosure:identifiers",
        label: "Identifiers",
        open: state.expanded.has("identifiers"),
        onToggle: () => state.onToggle("identifiers"),
        content: () => [
          kit.identifiers({
            key: "radar-identifiers",
            copied: state.copied,
            onCopy: state.onCopy,
            items: [
              { label: "Session", value: session.nativeSessionID ?? session.sessionID },
              { label: "Task", value: session.assignment?.taskID },
              { label: "Attempt", value: session.assignment?.attemptID },
              { label: "Call", value: selected?.callID },
            ],
          }),
        ],
      }),
    ]),
  ]
}

/** The Map group whose tasks a node lists. @param {{id: string, kind: string, parent: string | null}} node */
function groupOf(node) {
  const id = node.kind === "more" ? (node.parent ?? "") : node.id
  return id === "item:needs-you"
    ? "needs-you"
    : id === "item:failed"
      ? "failed"
      : id === "group:queue"
        ? "queued"
        : undefined
}

/**
 * Map system nodes (Runtime, Checks, Queue, You) get a facts inspector, not a session.
 * @param {any} state @param {any} node @returns {Child[]}
 */
function nodeBody(state, node) {
  const m = state.models
  const group = groupOf(node)
  const read = group && state.groupRead?.group === group ? state.groupRead.read : undefined
  const workers = ["group:runtime", "group:checks", "group:waiting"].includes(node.id)
    ? state.groupSessions(node.id)
    : []
  const more =
    read && read.indexing === false && read.total > read.tasks.length
      ? read.total - read.tasks.length
      : undefined
  return [
    kit.statRow(
      m
        .mapFacts(state.live, node)
        .filter((/** @type {any} */ fact) => ["Scheduler", "Participants"].includes(fact.label))
        .map((/** @type {any} */ fact) => ({ label: fact.label, value: fact.value })),
    ),
    read && read.indexing
      ? kit.note(
          "radar-group-indexing",
          "The task list is still being indexed; this group fills in when it is done.",
        )
      : null,
    read && read.indexing === false && read.tasks.length === 0 && group
      ? kit.note("radar-group-empty", m.emptyGroupNote(group))
      : null,
    read && read.indexing === false
      ? kit.rows({
          key: "radar-group-tasks",
          columns: [72, "fill"],
          label: "Tasks",
          items: read.tasks,
          row: (/** @type {any} */ task) => ({
            key: "group-task:" + task.taskID,
            onPress: state.onOpenTask
              ? () => state.onOpenTask(task.taskID, task.projectDirectory)
              : undefined,
            cells: [
              kit.cellText(task.reference ?? task.taskID.slice(0, 8), { mono: true }),
              kit.cellText(task.title),
            ],
          }),
        })
      : null,
    more ? kit.note("radar-group-more", `${more} more are in Tasks.`) : null,
    kit.rows({
      key: "radar-group-workers",
      columns: [72, "fill", "auto"],
      label: "Workers",
      items: workers,
      row: (/** @type {any} */ item) => ({
        key: "group-worker:" + item.node.id,
        onPress: () => state.onSelectNode(item.node.id),
        cells: [
          kit.cellText(item.session.assignment?.taskReference ?? "", { mono: true }),
          kit.cellText(m.sessionRole(item.session).label),
          kit.cellText(state.stateOf(item.session).word, { color: "text-weak" }),
        ],
      }),
    }),
    node.kind === "you"
      ? kit.note("radar-you", "Your session. Select the Architect or a worker to inspect it.")
      : null,
  ]
}

/**
 * The pane body for Monitor and Map.
 * @param {any} state @returns {Child[]}
 */
function renderPaneBody(state) {
  if (state.paneSession) return sessionBody(state, state.paneSession)
  if (state.paneNode) return nodeBody(state, state.paneNode)
  return [
    kit.note(
      "radar-pane-empty",
      state.view === "map"
        ? "Select a node on the map."
        : "Select a session to see what it is doing.",
    ),
  ]
}

module.exports = { groupOf, renderPaneActions, renderPaneBody, renderPaneHeader }
