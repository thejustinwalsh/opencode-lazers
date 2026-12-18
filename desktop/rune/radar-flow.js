// @ts-check

const ui = require("@opencode/ui")
const kit = require("./radar-kit")
const metrics = require("./ui-metrics").radar

/**
 * The Flow canvas and its pane (`src/radar/flow-view.tsx`): sessions on the left, destinations on
 * the right, a wire for each session and destination that met in the last two minutes.
 *
 * ```
 * layoutFlow ─► frame, headings, sessions, destinations   pinned boxes and text
 *            ─► links   "M x y V y q0 8 8 8 H x"          one frame: left and bottom border, round corner
 *            ─► edges   "M x0 y0 C mx y0 mx y1 x1 y1"     a polyline of turned 1-3 pt boxes
 * ```
 *
 * The host has no curve primitive. A wire is the same cubic sampled at even steps and joined by
 * straight runs short enough that the bends read as the curve.
 */

/** @typedef {import("@opencode/ui").Color} Color */
/** @typedef {UiNode | null | undefined | false} Child */

const DIM = 0.16

/**
 * The destination hues (`HUE`, `flow-view.tsx`); `tools` is `--lazers-hue-tools`.
 * @param {Color} tools @returns {Record<string, Color>}
 */
const huesOf = (tools) => ({
  model: tools,
  local: "status-warning",
  service: "text-strong",
  you: "status-warning",
})

/** @param {string} text @param {number} limit */
function truncate(text, limit) {
  return text.length > limit ? `${text.slice(0, Math.max(1, limit - 1))}…` : text
}

/** @param {number} t @param {number} a @param {number} b @param {number} c @param {number} d */
function cubic(t, a, b, c, d) {
  const u = 1 - t
  return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d
}

/**
 * One straight run from `(x1, y1)` to `(x2, y2)`, `width` thick and centred on the line. The box
 * turns about its top left corner, so that corner sits half a width off the line's start.
 * @param {string} key @param {number} x1 @param {number} y1 @param {number} x2 @param {number} y2
 * @param {number} width @param {Color} color @param {number} opacity @param {number} overlap
 */
function run(key, x1, y1, x2, y2, width, color, opacity, overlap) {
  const dx = x2 - x1
  const dy = y2 - y1
  const length = Math.hypot(dx, dy)
  const angle = Math.atan2(dy, dx)
  const half = width / 2
  return ui.box({
    key,
    pin: { left: x1 + half * Math.sin(angle), top: y1 - half * Math.cos(angle) },
    w: length + overlap,
    h: width,
    rotate: (angle * 180) / Math.PI,
    origin: { x: 0, y: 0 },
    fill: color,
    opacity,
  })
}

/** The runs every wire of a canvas may share: a busy window keeps the tree bounded. */
const RUN_BUDGET = 2400

/**
 * How many runs draw a wire: one for a flat wire, else enough that a run spans about eight
 * points of the curve, between 10 and `most`.
 * @param {{x0: number, y0: number, x1: number, y1: number}} edge @param {number} most
 */
function wireRuns(edge, most = 36) {
  if (Math.abs(edge.y1 - edge.y0) < 0.5) return 1
  const reach = Math.abs(edge.x1 - edge.x0) + Math.abs(edge.y1 - edge.y0)
  return Math.max(10, Math.min(most, Math.ceil(reach / 8)))
}

/**
 * A wire: `M x0 y0 C mx y0 mx y1 x1 y1`, stroked `width` wide.
 * @param {string} key @param {{x0: number, y0: number, x1: number, y1: number, mx: number, width: number}} edge
 * @param {Color} color @param {number} opacity @param {number=} most
 */
function wire(key, edge, color, opacity, most) {
  const count = wireRuns(edge, most)
  /** @type {UiNode[]} */
  const runs = []
  let x = edge.x0
  let y = edge.y0
  for (let index = 1; index <= count; index++) {
    const t = index / count
    const nextX = cubic(t, edge.x0, edge.mx, edge.mx, edge.x1)
    const nextY = cubic(t, edge.y0, edge.y0, edge.y1, edge.y1)
    // A hair of overlap hides the seam two antialiased ends would leave between runs.
    runs.push(
      run(
        key + ":" + index,
        x,
        y,
        nextX,
        nextY,
        edge.width,
        color,
        opacity,
        index < count ? 0.3 : 0,
      ),
    )
    x = nextX
    y = nextY
  }
  return runs
}

/**
 * A dashed circle outline as short turned boxes (`stroke-dasharray`).
 * @param {string} key @param {number} cx @param {number} cy @param {number} radius
 * @param {number} dash @param {number} gap @param {Color} color @param {number} opacity
 */
function dashedCircle(key, cx, cy, radius, dash, gap, color, opacity) {
  const count = Math.max(4, Math.round((2 * Math.PI * radius) / (dash + gap)))
  /** @type {UiNode[]} */
  const dashes = []
  for (let index = 0; index < count; index++) {
    const angle = (index / count) * 2 * Math.PI
    dashes.push(
      ui.box({
        key: key + ":" + index,
        pin: {
          left: cx + radius * Math.cos(angle) - dash / 2,
          top: cy + radius * Math.sin(angle) - 0.5,
        },
        w: dash,
        h: 1,
        rotate: (angle * 180) / Math.PI + 90,
        fill: color,
        opacity,
      }),
    )
  }
  return dashes
}

/**
 * A circle outline centred on `(cx, cy)`.
 * @param {string} key @param {number} cx @param {number} cy @param {number} radius
 * @param {number} width @param {Color} color @param {number} opacity @param {Color=} fill
 */
function circle(key, cx, cy, radius, width, color, opacity, fill) {
  const outer = radius + width / 2
  return ui.box({
    key,
    pin: { left: cx - outer, top: cy - outer },
    w: outer * 2,
    h: outer * 2,
    radius: outer,
    border: color,
    borderWidth: width,
    fill,
    opacity,
  })
}

/**
 * @param {{models: any, model: any, width: number, selection: {kind: string, id: string} | null, tools: Color, reducedMotion: boolean, onSelect: (selection: {kind: "session" | "destination", id: string} | null) => void}} props
 */
function renderFlowCanvas(props) {
  const m = props.models
  const layout = m.layoutFlow(props.model, props.width)
  const related = m.flowRelated(props.model, props.selection)
  const hue = huesOf(props.tools)
  const selection = props.selection
  /** @param {string} id */
  const sessionDim = (id) => {
    if (!related) return false
    const session = layout.sessions.find((/** @type {any} */ item) => item.sessionID === id)
    return !related.sessions.has(id) && !(session?.depth === 0 && selection?.kind === "session")
  }
  /** @param {string} id */
  const destDim = (id) => related !== undefined && !related.destinations.has(id)
  /** @param {string} key */
  const edgeDim = (key) => related !== undefined && !related.edgeKeys.has(key)
  /** @param {{kind: "session" | "destination", id: string}} next */
  const toggle = (next) =>
    props.onSelect(
      selection && selection.kind === next.kind && selection.id === next.id ? null : next,
    )
  /** @type {Child[]} */
  const children = []

  // `.lazers-radar-flow-frame`: the session column, a 4 % interactive wash inside a hairline.
  children.push(
    ui.box(
      {
        key: "flow-frame",
        pin: { left: layout.frame.x, top: layout.frame.y },
        w: layout.frame.width,
        h: layout.frame.height,
        radius: 8,
        border: "border-weak",
        borderWidth: 1,
      },
      [
        ui.box({
          pin: { left: 0, top: 0, right: 0, bottom: 0 },
          radius: 8,
          fill: "text-interactive",
          opacity: 0.04,
        }),
      ],
    ),
  )

  // `.lazers-radar-flow-link`: down the parent's side, round the corner, across to the child.
  for (const link of layout.links) {
    const match = /^M(-?[\d.]+) (-?[\d.]+)V(-?[\d.]+)q0 8 8 8H(-?[\d.]+)$/.exec(link.d)
    if (!match) continue
    const [x, top, turn, end] = [
      Number(match[1]),
      Number(match[2]),
      Number(match[3]),
      Number(match[4]),
    ]
    const stroke = 1.25
    children.push(
      ui.frame({
        key: "flow-link:" + link.sessionID,
        pin: { left: x - stroke / 2, top },
        w: end - (x - stroke / 2),
        h: turn + 8 + stroke / 2 - top,
        border: "border-base",
        borderSides: [0, 0, stroke, stroke],
        corners: [0, 0, 0, 8 + stroke / 2],
        opacity: sessionDim(link.sessionID) ? DIM : 1,
      }),
    )
  }

  for (const heading of layout.headings)
    children.push(
      ui.text(heading.label, {
        key: "flow-heading:" + heading.label + ":" + heading.y,
        pin: { left: heading.x - 200, top: heading.y - 9 },
        w: 200,
        size: metrics.flowGroup,
        lineHeight: 12,
        weight: "medium",
        tracking: 0.76,
        color: "text-weak",
        textAlign: "end",
        noWrap: true,
      }),
    )

  const reach = layout.edges[0]?.x1 ?? layout.frame.x + layout.frame.width + 36
  for (const dest of layout.destinations) {
    const selected = selection?.kind === "destination" && selection.id === dest.id
    const color = hue[dest.kind] ?? "text-strong"
    const left = reach + 4
    children.push(
      ui.row(
        {
          key: "flow-dest:" + dest.id,
          pin: { left, top: dest.y - 9.5 },
          w: dest.x + 5 - left,
          h: 18,
          gap: 0,
          align: "center",
          justify: "end",
          opacity: destDim(dest.id) ? DIM : 1,
          role: "button",
          label:
            `${dest.name}, ${dest.count} ${dest.count === 1 ? "flow" : "flows"}` +
            (selected ? ", selected" : ""),
          help: dest.name,
          focusable: true,
          cursor: "pointer",
          onPress: () => toggle({ kind: "destination", id: dest.id }),
        },
        [
          ui.text(truncate(dest.name, layout.sinkChars), {
            size: metrics.flowSink,
            lineHeight: 15,
            color: "text-base",
            noWrap: true,
          }),
          layout.narrow
            ? null
            : ui.text(String(dest.count), {
                size: metrics.flowCount,
                lineHeight: 15,
                mono: true,
                color: "text-weak",
                noWrap: true,
                ml: 4,
              }),
          ui.box({ w: 9, h: 9, ml: 8, radius: 2, border: color, borderWidth: 1 }, [
            ui.box({
              pin: { left: 0, top: 0, right: 0, bottom: 0 },
              radius: 2,
              fill: color,
              opacity: 0.22,
            }),
          ]),
        ],
      ),
    )
  }

  const most = Math.max(10, Math.min(36, Math.floor(RUN_BUDGET / Math.max(1, layout.edges.length))))
  for (const edge of layout.edges) {
    const key = `${edge.sessionID}>${edge.destID}`
    const kind = props.model.destinations.find(
      (/** @type {any} */ dest) => dest.id === edge.destID,
    )?.kind
    const faded = edgeDim(key) ? DIM : 1
    children.push(
      ...wire("flow-edge:" + key, edge, hue[kind] ?? "text-strong", edge.opacity * faded, most),
    )
    // Rune has no motion along a path, so a running wire carries the still marks the original
    // draws under reduced motion; they breathe unless motion is reduced.
    if (edge.running)
      edge.dots.forEach((/** @type {{x: number, y: number}} */ dot, /** @type {number} */ index) =>
        children.push(
          ui.box(
            {
              key: "flow-dot:" + key + ":" + index,
              pin: { left: dot.x - 1.8, top: dot.y - 1.8 },
              w: 3.6,
              h: 3.6,
              opacity: 0.9 * faded,
            },
            [
              ui.box({
                w: "full",
                h: "full",
                radius: 1.8,
                fill: "text-strong",
                ...(props.reducedMotion ? {} : { loop: "blink:1.6:0.3" }),
              }),
            ],
          ),
        ),
      )
  }

  for (const session of layout.sessions) {
    const running = session.tone === "run" && !session.waiting && !session.doingFailed
    /** @type {Color} */
    const color = session.doingFailed
      ? "status-danger"
      : session.waiting
        ? "status-warning"
        : session.tone === "run"
          ? "text-interactive"
          : "icon-base"
    const selected = selection?.kind === "session" && selection.id === session.sessionID
    const name = layout.narrow ? m.abbreviateRole(session.role) : session.role
    // Characters left on the name line for the title, after the role and reference.
    const titleRoom = session.title
      ? Math.floor((layout.frame.width - (session.x + 14) - 12) / 6.2) -
        (name.length + (session.ref ? session.ref.length + 1 : 0) + 3)
      : 0
    // The group is the row's hit area; its marks are placed from the node's centre.
    const left = session.x - 14
    const top = session.y - 16
    const cx = 14
    const cy = 16
    /** @type {Child[]} */
    const marks = []
    if (running) marks.push(circle("halo", cx, cy, 11, 1, color, 0.28))
    if (session.waiting) marks.push(...dashedCircle("wait", cx, cy, 11, 2, 3, color, 0.4))
    if (selected) marks.push(circle("selected", cx, cy, 12.5, 1.25, "text-strong", 1))
    marks.push(circle("node", cx, cy, 6.5, 1.5, color, 1, "bg-base"))
    if (running)
      marks.push(
        ui.box({
          key: "run",
          pin: { left: cx, top: cy - 4 },
          w: 4,
          h: 8,
          corners: [0, 4, 4, 0],
          fill: color,
        }),
      )
    if (session.doingFailed)
      for (const turn of [45, -45])
        marks.push(
          ui.box({
            key: "failed:" + turn,
            pin: { left: cx - 3.4 - 0.7, top: cy - 0.7 },
            w: 6.8 + 1.4,
            h: 1.4,
            radius: 0.7,
            rotate: turn,
            fill: color,
          }),
        )
    if (session.waiting)
      marks.push(
        ui.box({
          key: "waiting-stem",
          pin: { left: cx - 0.75, top: cy - 3.4 - 0.75 },
          w: 1.5,
          h: 3.6 + 1.5,
          radius: 0.75,
          fill: color,
        }),
        ui.box({
          key: "waiting-dot",
          pin: { left: cx - 0.75, top: cy + 2.8 - 0.75 },
          w: 1.5,
          h: 1.5,
          radius: 0.75,
          fill: color,
        }),
      )
    marks.push(
      ui.row(
        { key: "name", pin: { left: cx + 14, top: cy - 14 }, h: 16, gap: 4, align: "center" },
        [
          ui.text(name, {
            size: metrics.flowText,
            lineHeight: 16,
            weight: "medium",
            color: "text-strong",
            noWrap: true,
          }),
          session.ref
            ? ui.text(session.ref, {
                size: metrics.flowRef,
                lineHeight: 16,
                mono: true,
                color: "text-weak",
                noWrap: true,
              })
            : null,
          !layout.narrow && titleRoom > 3
            ? ui.text("· " + truncate(session.title, titleRoom), {
                size: metrics.flowTitle,
                lineHeight: 16,
                color: "text-weak",
                noWrap: true,
              })
            : null,
        ],
      ),
    )
    if (session.doing)
      marks.push(
        ui.text(truncate(session.doing, layout.doingChars), {
          key: "doing",
          pin: { left: cx + 14, top: cy + 1 },
          size: metrics.flowDoing,
          lineHeight: 14,
          mono: true,
          color: session.doingFailed
            ? "status-danger"
            : session.waiting
              ? "status-warning"
              : "text-weak",
          noWrap: true,
        }),
      )
    children.push(
      ui.box(
        {
          key: "flow-session:" + session.sessionID,
          pin: { left, top },
          w: layout.frame.width - session.x + 6,
          h: 34,
          opacity: sessionDim(session.sessionID) ? DIM : 1,
          role: "button",
          label:
            [session.role, session.ref, session.doing].filter(Boolean).join(", ") +
            (selected ? ", selected" : ""),
          // The labels are cut to the column; the tooltip carries them whole.
          help: [session.role, session.ref, session.title, session.doing]
            .filter(Boolean)
            .join(" · "),
          focusable: true,
          cursor: "pointer",
          onPress: () => toggle({ kind: "session", id: session.sessionID }),
        },
        marks,
      ),
    )
  }

  return ui.box(
    {
      key: "radar-flowcanvas",
      role: "group",
      label: "Radar flow",
      w: layout.width,
      h: layout.height,
    },
    children,
  )
}

/**
 * The details pane header while Flow is shown: Feed and Models tabs. They stay usable while the
 * pane is collapsed; choosing one is the caller's cue to open the pane on it.
 * @param {{feedCount: number, modelsCount: number, tab: string, onTab: (tab: "feed" | "models") => void}} props
 */
function renderFlowTabs(props) {
  /** @param {"feed" | "models"} id @param {string} text @param {number} count */
  const tab = (id, text, count) =>
    ui.col(
      {
        key: "radar-flow-tab:" + id,
        role: "tab",
        label: `${text} ${count}` + (props.tab === id ? ", selected" : ""),
        focusable: true,
        cursor: "pointer",
        h: metrics.flowTabHeight,
        justify: "center",
        onPress: () => props.onTab(id),
      },
      [
        ui.row({ gap: 4, align: "center", h: metrics.flowTabHeight - 2 }, [
          ui.text(text, {
            size: metrics.flowTab,
            color: props.tab === id ? "text-strong" : "text-weak",
            noWrap: true,
          }),
          ui.text(String(count), {
            size: metrics.flowTab,
            tabular: true,
            color: props.tab === id ? "text-strong" : "text-weak",
            noWrap: true,
          }),
        ]),
        ui.box({ w: "full", h: 1, fill: props.tab === id ? "text-strong" : undefined }),
      ],
    )
  return ui.row(
    {
      key: "radar-flow-tabs",
      role: "group",
      label: "Flow detail",
      gap: metrics.flowTabGap,
      align: "center",
    },
    [tab("feed", "Feed", props.feedCount), tab("models", "Models", props.modelsCount)],
  )
}

/**
 * The right side of the pane header: the selection chip with Clear, or the window.
 * @param {{selection: unknown, selectionLabel: string, onClear: () => void}} props
 */
function renderFlowActions(props) {
  if (!props.selection)
    return [
      ui.text("last 2 min", {
        key: "radar-flow-window",
        size: metrics.flowWindow,
        color: "text-weak",
        noWrap: true,
      }),
    ]
  return [
    ui.text(props.selectionLabel, {
      key: "radar-flow-selected",
      size: 12.5,
      color: "text-interactive",
      noWrap: true,
      truncate: true,
      shrink: true,
    }),
    kit.textButton({ key: "radar-flow-clear", text: "Clear", onPress: props.onClear }),
  ]
}

/**
 * The pane body: the feed rows or the model cards, filtered by the selection.
 * @param {{models: any, model: any, selection: unknown, now: number, tab: string, narrow: boolean, tools: Color}} props
 */
function renderFlowBody(props) {
  const m = props.models
  const hue = huesOf(props.tools)
  if (props.tab === "feed") {
    const feed = m.filterFeed(props.model, props.selection)
    return ui.col(
      { key: "radar-feed", role: "list", label: "Flow feed", w: "full", minW: 0 },
      feed.flatMap((/** @type {any} */ row) => [
        ui.divider({ key: "feed-rule:" + row.id }),
        ui.row(
          {
            key: "feed:" + row.id,
            role: "listitem",
            w: "full",
            minW: 0,
            // The row is 25 with the hairline above it.
            h: metrics.feedRow - 1,
            gap: metrics.feedGap,
            align: "center",
          },
          [
            ui.text(m.feedWhen(row, props.now), {
              w: 38,
              size: metrics.feedWhen,
              mono: true,
              color: row.live ? "text-interactive" : "text-weak",
              noWrap: true,
            }),
            ui.row({ w: props.narrow ? 48 : 110, minW: 0, gap: 4, align: "center", clip: true }, [
              row.ref
                ? ui.text(row.ref, {
                    size: metrics.feedDetail,
                    mono: true,
                    color: "text-weak",
                    noWrap: true,
                  })
                : null,
              props.narrow
                ? null
                : ui.text(row.ref ? m.abbreviateRole(row.role) : row.role, {
                    size: metrics.feed,
                    color: "text-base",
                    noWrap: true,
                    truncate: true,
                    shrink: true,
                  }),
            ]),
            ui.row({ w: props.narrow ? 84 : 92, minW: 0, gap: 6, align: "center" }, [
              ui.box({
                w: metrics.feedSwatch,
                h: metrics.feedSwatch,
                radius: 2,
                fill: hue[row.kind] ?? "text-strong",
              }),
              ui.text(row.destName, {
                size: metrics.feed,
                color: "text-base",
                noWrap: true,
                truncate: true,
                shrink: true,
              }),
            ]),
            ui.text(row.detail, {
              grow: 1,
              w: 0,
              minW: 0,
              shrink: true,
              size: metrics.feedDetail,
              mono: true,
              color: row.failed ? "status-danger" : "text-base",
              noWrap: true,
              truncate: true,
              help: row.detail,
            }),
          ],
        ),
      ]),
    )
  }
  return ui.col({ key: "radar-models", w: "full", minW: 0, gap: 8 }, [
    ...props.model.models.map((/** @type {any} */ card) => {
      const total = card.shares.reduce(
        (/** @type {number} */ sum, /** @type {any} */ share) => sum + share.calls,
        0,
      )
      /** @param {string} key @param {string} value @param {string} caption */
      const figure = (key, value, caption) =>
        ui.col({ key, w: 0, minW: 0, grow: 1 }, [
          ui.text(value, {
            size: metrics.modelFigure,
            mono: true,
            color: "text-base",
            noWrap: true,
          }),
          ui.text(caption, {
            size: metrics.modelCaption,
            mono: true,
            color: "text-weak",
            noWrap: true,
          }),
        ])
      return ui.col(
        {
          key: "model:" + card.id,
          w: "full",
          minW: 0,
          px: 12,
          py: 10,
          radius: metrics.modelRadius,
          border: "border-weak",
          borderWidth: 1,
          fill: "surface-1",
          opacity: card.active ? 1 : 0.55,
        },
        [
          ui.row({ w: "full", minW: 0, gap: 8, align: "center" }, [
            // The model hue is the same swatch its destination carries on the canvas.
            ui.box({ w: 9, h: 9, radius: 2, border: props.tools, borderWidth: 1 }, [
              ui.box({
                pin: { left: 0, top: 0, right: 0, bottom: 0 },
                radius: 2,
                fill: props.tools,
                opacity: 0.22,
              }),
            ]),
            ui.text(card.name, {
              size: metrics.modelTitle,
              weight: "medium",
              color: "text-strong",
              noWrap: true,
              truncate: true,
              shrink: true,
            }),
            card.effort
              ? ui.text(card.effort, { size: metrics.modelTitle, color: "text-weak", noWrap: true })
              : null,
            ui.box({ grow: 1, minW: 0 }),
            card.active
              ? ui.text("active", {
                  size: metrics.modelWhen,
                  color: "text-interactive",
                  noWrap: true,
                })
              : ui.text(m.modelWhen(card, props.now), {
                  size: metrics.modelWhen,
                  color: "text-weak",
                  noWrap: true,
                }),
            card.active && card.rate !== null
              ? ui.text(m.compactCount(card.rate) + "/min", {
                  size: metrics.modelWhen,
                  mono: true,
                  color: "text-weak",
                  noWrap: true,
                })
              : null,
          ]),
          ui.row({ w: "full", minW: 0, mt: 6, align: "start" }, [
            card.inputTokens !== null
              ? figure("in", m.compactCount(card.inputTokens), "in · 2 min")
              : null,
            card.outputTokens !== null
              ? figure("out", m.compactCount(card.outputTokens), "out")
              : null,
            figure("calls", String(card.calls), "calls"),
          ]),
          total > 0
            ? ui.row(
                { w: "full", h: metrics.modelBar, mt: 8, radius: 2, clip: 2, fill: "border-weak" },
                card.shares.map((/** @type {any} */ share, /** @type {number} */ index) =>
                  ui.box({
                    key: "share:" + share.sessionID,
                    w: /** @type {`${number}%`} */ (`${(share.calls / total) * 100}%`),
                    h: metrics.modelBar,
                    fill: index === 0 ? "text-interactive" : props.tools,
                    opacity: index === 0 ? 1 : 0.7,
                  }),
                ),
              )
            : null,
        ],
      )
    }),
    ui.text("Bar: share of the last two minutes by session. Active models sort first.", {
      key: "radar-flow-note",
      size: metrics.flowNote,
      lineHeight: 16.5,
      color: "text-weak",
      wrap: true,
      shrink: true,
      pt: 4,
      pb: 8,
    }),
  ])
}

module.exports = {
  cubic,
  renderFlowActions,
  renderFlowBody,
  renderFlowCanvas,
  renderFlowTabs,
  wire,
  wireRuns,
}
