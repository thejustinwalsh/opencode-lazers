// @ts-check

const ui = require("@opencode/ui")
const kit = require("./radar-kit")
const metrics = require("./ui-metrics").radar

/**
 * The Monitor list (`RadarMonitorView`'s session rows, `src/radar/monitor-view.tsx`): the current
 * Architect first, workers nested under it behind a guide line, and under each session its
 * concurrent activity lane, the calls still running plus the one that finished last.
 *
 * ```
 * [icon] Role  LZ-99 · title                    model · effort   state age
 *          [icon] tool  argument                                    0:42
 *          [icon] tool  argument                                  3s ago
 *   │ [ring] Worker ...
 * ```
 */

/** @typedef {import("@opencode/ui").Color} Color */
/** @typedef {UiNode | null | undefined | false} Child */

/**
 * `[icon] tool  argument  elapsed`: one call of a session's activity lane.
 * @param {any} state @param {any} line
 */
function callRow(state, line) {
  const view = state.models.callRow(line)
  const selected = state.selectedCallID === line.id
  /** @type {Color} */
  const iconColor = view.failed ? "status-danger" : view.current ? "text-interactive" : "text-weak"
  return ui.row(
    {
      key: "call:" + line.id,
      role: "button",
      label:
        [view.tool, view.argument, state.callWhen(line)].filter(Boolean).join(", ") +
        (selected ? ", selected" : ""),
      focusable: true,
      cursor: "pointer",
      w: "full",
      minW: 0,
      minH: metrics.callHeight,
      px: 8,
      py: 2,
      gap: metrics.callGap,
      radius: 6,
      align: "center",
      fill: selected ? "surface-hover" : undefined,
      hover: "surface-hover",
      hoverTransition: "instant",
      onPress: () => state.onSelectLine(line),
    },
    [
      ui.row({ w: 16, h: 16, center: true }, [ui.icon(view.icon, { size: 16, color: iconColor })]),
      // The tool column is 44 wide; a longer name keeps its letters and moves the argument.
      ui.text(view.tool, {
        minW: 44,
        size: metrics.call,
        mono: true,
        color: "text-strong",
        noWrap: true,
      }),
      ui.text(view.argument ?? "", {
        grow: 1,
        w: 0,
        minW: 0,
        shrink: true,
        size: metrics.call,
        mono: true,
        color: view.failed ? "status-danger" : "text-base",
        noWrap: true,
        truncate: true,
        help: view.argument ?? undefined,
      }),
      ui.text(state.callWhen(line), {
        size: 11,
        mono: true,
        tabular: true,
        color: "text-weak",
        textAlign: "end",
        noWrap: true,
      }),
    ],
  )
}

/**
 * One session and everything under it.
 * @param {any} state @param {string} id @returns {UiNode | null}
 */
function sessionRow(state, id) {
  const m = state.models
  const session = state.sessionByID.get(id)
  if (!session) return null
  const activity = state.activityOf(session)
  const lines = activity?.lines ?? []
  const children = state.groups.children.get(id) ?? []
  const lastActivity = activity?.lastActivityAt ?? null
  const model = m.sessionModel(state.live, session)
  const age = lastActivity === null ? "" : m.formatAge(state.now - lastActivity)
  const selected = state.selectedSessionID === id
  const tone = m.sessionTone(session)
  const role = m.sessionRole(session)
  const word = String(state.stateOf(session).word).toLowerCase()
  // Offline and reconnecting: state words lose their colour; the last snapshot stays.
  /** @type {Color} */
  const hue =
    !state.muted && (tone === "running" || tone === "checking") ? "text-interactive" : "text-weak"
  const reference = session.assignment?.taskReference
  const title = m.sessionTaskTitle(session)
  const task = m.sessionTask(session)
  return ui.col({ key: "session:" + id, role: "listitem", w: "full", minW: 0 }, [
    ui.row(
      {
        key: "session-main:" + id,
        role: "button",
        label:
          [
            `${role.label}${task ? ` · ${task}` : ""}`,
            word,
            model?.label ? `model ${model.label}` : "",
            age ? `last activity ${age}` : "",
          ]
            .filter(Boolean)
            .join(", ") + (selected ? ", selected" : ""),
        focusable: true,
        cursor: "pointer",
        w: "full",
        minW: 0,
        minH: metrics.sessionHeight,
        px: 10,
        gap: metrics.sessionGap,
        radius: metrics.sessionRadius,
        align: "center",
        fill: selected ? "surface-hover" : undefined,
        hover: "surface-hover",
        hoverTransition: "instant",
        onPress: () => state.onSelectSession(id),
      },
      [
        session.isCurrentArchitect === true
          ? ui.row({ w: metrics.sessionIcon, h: metrics.sessionIcon, center: true }, [
              ui.icon(role.icon, { size: metrics.sessionIcon, color: hue }),
            ])
          : kit.ring(m.sessionGlyph(session), hue),
        ui.text(role.label, {
          size: metrics.sessionRole,
          weight: "medium",
          color: "text-strong",
          noWrap: true,
        }),
        ui.row({ grow: 1, w: 0, minW: 0, gap: 6, align: "center", clip: true }, [
          reference
            ? ui.text(reference, {
                size: metrics.sessionRef,
                mono: true,
                color: "text-weak",
                noWrap: true,
              })
            : null,
          // Narrow rows drop the title and keep role, reference, model and state.
          !state.narrow && title && title !== reference
            ? ui.text((reference ? "" : "· ") + title, {
                size: metrics.sessionRole,
                color: "text-weak",
                noWrap: true,
                truncate: true,
                shrink: true,
              })
            : null,
        ]),
        model
          ? ui.text(model.model + (model.effort && !state.narrow ? " · " + model.effort : ""), {
              size: metrics.sessionModel,
              color: "text-weak",
              noWrap: true,
              help: model.detail,
            })
          : null,
        ui.row({ minW: 56, gap: 6, align: "center", justify: "end" }, [
          word ? ui.text(word, { size: metrics.sessionWhen, color: hue, noWrap: true }) : null,
          age
            ? ui.text(age.replace(" ago", ""), {
                size: metrics.sessionAge,
                mono: true,
                tabular: true,
                color: "text-weak",
                noWrap: true,
                help: `Last activity ${state.clock(lastActivity)}`,
              })
            : null,
        ]),
      ],
    ),
    lines.length > 0
      ? ui.col(
          {
            key: "session-lines:" + id,
            role: "list",
            label: `${role.label}${task ? ` · ${task}` : ""} activity`,
            w: "full",
            minW: 0,
            pl: state.narrow ? 24 : 26,
            pb: 4,
          },
          lines.map((/** @type {any} */ line) => callRow(state, line)),
        )
      : null,
    children.length > 0
      ? // Workers sit under their Architect, joined by a guide line.
        ui.row({ key: "session-children:" + id, w: "full", minW: 0, pl: 15 }, [
          ui.frame(
            {
              role: "list",
              label: "Workers",
              grow: 1,
              w: 0,
              minW: 0,
              pl: 4,
              border: "border-base",
              borderSides: [0, 0, 0, 1],
            },
            children.map((/** @type {string} */ child) => sessionRow(state, child)),
          ),
        ])
      : null,
  ])
}

/**
 * `.lazers-radar-idle`: what is true when the view has nothing to list.
 * @param {{key: string, heading: string, lines: string[], onOpenTasks?: () => void}} props
 */
function idle(props) {
  return ui.col(
    { key: props.key, w: "full", minW: 0, pt: 56, pb: 12, px: 16, gap: 6, align: "center" },
    [
      ui.text(props.heading, {
        size: metrics.idleTitle,
        weight: "semibold",
        color: "text-strong",
        textAlign: "center",
        wrap: true,
        shrink: true,
      }),
      ...props.lines.filter(Boolean).map((line, index) =>
        ui.text(line, {
          key: "idle-line:" + index,
          size: metrics.idleText,
          lineHeight: 19,
          color: "text-weak",
          textAlign: "center",
          maxW: 272,
          wrap: true,
          shrink: true,
        }),
      ),
      props.onOpenTasks
        ? ui.row(
            {
              key: props.key + ":tasks",
              role: "button",
              label: "Open Tasks",
              focusable: true,
              cursor: "pointer",
              mt: 8,
              minH: 28,
              px: 12,
              radius: 6,
              align: "center",
              border: "border-base",
              borderWidth: 1,
              hover: "surface-hover",
              onPress: props.onOpenTasks,
            },
            [ui.text("Open Tasks", { size: 13, color: "text-strong", noWrap: true })],
          )
        : null,
    ],
  )
}

/**
 * The Monitor's sessions, or the idle sentence when none is running.
 * @param {any} state
 */
function renderMonitorList(state) {
  const m = state.models
  const leading = state.groups.leading
  if (!(leading.length > 0 && (state.showIdle || (state.visibility?.active.size ?? 0) > 0)))
    return idle({
      key: "radar-idle",
      heading: state.partialInventory ? "No running sessions on these pages" : "Nothing is running",
      lines: [
        state.partialInventory
          ? "More sessions or assignments are outside these pages."
          : m.idleSentence(state.live),
      ],
      onOpenTasks: state.onOpenTasks,
    })
  return ui.col(
    { key: "radar-sessions", role: "list", label: "Sessions", w: "full", minW: 0 },
    leading.map((/** @type {string} */ id) => sessionRow(state, id)),
  )
}

module.exports = { idle, renderMonitorList }
