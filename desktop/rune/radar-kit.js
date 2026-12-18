// @ts-check

const ui = require("@opencode/ui")
const metrics = require("./tasks-controls").metrics
const radar = require("./ui-metrics").radar

/**
 * The details kit (`src/details/components.tsx`, `styles.ts`) as native nodes: the same pieces at
 * the same sizes, so the Radar inspector reads as the shipped one. Colors are host tokens.
 */

/** @typedef {import("@opencode/ui").Color} Color */
/** @typedef {UiNode | null | undefined | false} Child */

/**
 * A kit tone as its host hue (`[data-lazers-tone]`).
 * @type {Record<string, Color>}
 */
const TONES = {
  warning: "status-warning",
  critical: "status-danger",
  success: "status-success",
  interactive: "text-interactive",
  neutral: "text-base",
}
/** @param {string | undefined} tone @returns {Color} */
const toneColor = (tone) => TONES[tone ?? "neutral"] ?? "text-base"

/**
 * `--lazers-hue-tools`: the interactive hue mixed 58/42 with the critical one. Host tokens resolve
 * to `#RRGGBBAA`; an unresolvable pair keeps the interactive token.
 * @param {string} interactive @param {string} critical @returns {Color}
 */
function toolsHue(interactive, critical) {
  if (!/^#[0-9a-f]{8}$/i.test(interactive) || !/^#[0-9a-f]{8}$/i.test(critical))
    return "text-interactive"
  const color = [1, 3, 5]
    .map((offset) =>
      Math.round(
        Number.parseInt(interactive.slice(offset, offset + 2), 16) * 0.58 +
          Number.parseInt(critical.slice(offset, offset + 2), 16) * 0.42,
      )
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")
  return /** @type {Color} */ ("#" + color)
}

/**
 * `.lazers-radar-text-button`: a quiet text control.
 * @param {{key: string, text: string, label?: string, color?: Color, size?: number, h?: number, px?: number, help?: string, disabled?: boolean, selected?: boolean, role?: Role, onPress: () => void}} props
 */
function textButton(props) {
  return ui.row(
    {
      key: props.key,
      role: props.role ?? "button",
      label: props.label ?? props.text,
      help: props.help,
      focusable: true,
      cursor: "pointer",
      disabled: props.disabled,
      minH: props.h ?? 28,
      px: props.px ?? 8,
      radius: 6,
      align: "center",
      hover: "surface-hover",
      hoverTransition: "instant",
      onPress: props.onPress,
    },
    [
      ui.text(props.text, {
        size: props.size ?? 13,
        color: props.color ?? "text-base",
        noWrap: true,
      }),
    ],
  )
}

/**
 * The ⋯ control that opens a menu beside itself; its key is the menu's anchor.
 * @param {{key: string, label: string, onPress: () => void}} props
 */
function moreButton(props) {
  return ui.row(
    {
      key: props.key,
      role: "button",
      label: props.label,
      help: props.label,
      focusable: true,
      cursor: "pointer",
      w: 24,
      h: 24,
      gap: 2,
      center: true,
      radius: 4,
      hover: "surface-hover",
      menuTrigger: true,
      onPress: props.onPress,
    },
    [0, 1, 2].map((index) =>
      ui.box({ key: "dot:" + index, w: 2, h: 2, radius: 1, fill: "icon-weak" }),
    ),
  )
}

/**
 * `.lazers-kit-label`: a state that changes how a number reads. A 1 px border and a 22 % fill in
 * the tone's hue.
 * @param {string} text @param {string} tone @param {string=} help
 */
function label(text, tone, help) {
  const hue = toneColor(tone)
  return ui.box({ h: 18, radius: 3, border: hue, borderWidth: 1, help, label: text }, [
    ui.box({ pin: { left: 0, top: 0, right: 0, bottom: 0 }, radius: 3, fill: hue, opacity: 0.22 }),
    ui.row({ h: 18, px: 5, align: "center" }, [
      ui.text(text, { size: 11, color: "text-strong", noWrap: true }),
    ]),
  ])
}

/**
 * `.lazers-kit-stats`: up to four label and value columns between two hairlines. A column with no
 * value is not rendered.
 * @param {ReadonlyArray<{label: string, value?: string | number | null, note?: {text: string, tone: string, title?: string}}>} stats
 */
function statRow(stats) {
  const shown = stats
    .filter(
      (stat) => (stat.value !== undefined && stat.value !== null && stat.value !== "") || stat.note,
    )
    .slice(0, 4)
  if (shown.length === 0) return null
  return ui.col({ key: "stats", w: "full", minW: 0 }, [
    ui.divider(),
    ui.row(
      { w: "full", minW: 0, gap: metrics.statGap, py: 10, align: "start" },
      shown.map((stat) =>
        ui.col({ key: "stat:" + stat.label, w: 0, minW: 0, grow: 1, gap: 2 }, [
          ui.text(stat.label, { size: metrics.statLabel, color: "text-weak", noWrap: true }),
          ui.row({ w: "full", minW: 0, gap: 4, align: "center" }, [
            stat.value !== undefined && stat.value !== null && stat.value !== ""
              ? ui.text(String(stat.value), {
                  size: metrics.statValue,
                  mono: true,
                  color: "text-strong",
                  noWrap: true,
                  truncate: true,
                  shrink: true,
                  help: String(stat.value),
                })
              : null,
            stat.note ? label(stat.note.text, stat.note.tone, stat.note.title) : null,
          ]),
        ]),
      ),
    ),
    ui.divider(),
  ])
}

/**
 * `.lazers-kit-section`: a weak title row and its content.
 * @param {string} key @param {string} heading @param {Child[]} children @param {Child=} aside
 */
function section(key, heading, children, aside) {
  return ui.col({ key, w: "full", minW: 0, gap: metrics.sectionGap }, [
    ui.row({ w: "full", minW: 0, gap: 8, align: "center", justify: "between" }, [
      ui.text(heading, { size: metrics.sectionLabel, color: "text-weak", noWrap: true }),
      aside,
    ]),
    ...children,
  ])
}

/**
 * One column of a `Rows` grid: a fixed width in points, `"fill"` for the `minmax(0, 1fr)` column
 * or `"auto"` for its content's width.
 * @typedef {number | "fill" | "auto"} Column
 */

/**
 * A cell of a `Rows` row, laid out by its column.
 * @param {Column} column @param {UiNode} node
 */
function cell(column, node) {
  if (column === "fill") return ui.row({ grow: 1, minW: 0, w: 0, align: "center" }, [node])
  if (column === "auto") return ui.row({ align: "center" }, [node])
  return ui.row({ w: column, minW: 0, align: "center" }, [node])
}

/**
 * `.lazers-kit-rows`: flat rows with hairlines and an optional 26 px weak header. Not rendered
 * when there are no items.
 * @template T
 * @param {{key: string, columns: readonly Column[], header?: readonly string[], items: readonly T[], label?: string, row: (item: T, index: number) => {key: string, cells: UiNode[], onPress?: () => void, help?: string}}} props
 */
function rows(props) {
  if (props.items.length === 0) return null
  /** @param {UiNode[]} cells */
  const line = (cells) => cells.map((node, index) => cell(props.columns[index] ?? "auto", node))
  return ui.col({ key: props.key, w: "full", minW: 0, role: "list", label: props.label }, [
    props.header
      ? ui.row(
          { key: "head", w: "full", minW: 0, minH: 26, gap: 12, align: "center" },
          line(
            props.header.map((name) =>
              ui.text(name, { size: 12, color: "text-weak", noWrap: true }),
            ),
          ),
        )
      : null,
    props.header ? ui.divider({ key: "head-rule" }) : null,
    ...props.items.flatMap((item, index) => {
      const view = props.row(item, index)
      return [
        ui.row(
          {
            key: view.key,
            w: "full",
            minW: 0,
            minH: 28,
            gap: 12,
            align: "center",
            help: view.help,
            ...(view.onPress
              ? {
                  role: /** @type {const} */ ("button"),
                  focusable: true,
                  cursor: /** @type {const} */ ("pointer"),
                  hover: /** @type {const} */ ("surface-hover"),
                  hoverTransition: /** @type {const} */ ("instant"),
                  onPress: view.onPress,
                }
              : {}),
          },
          line(view.cells),
        ),
        index < props.items.length - 1 ? ui.divider({ key: view.key + ":rule" }) : null,
      ]
    }),
  ])
}

/**
 * A cell's text: 12.5 px, one line, cut with an ellipsis.
 * @param {string} text @param {UiTextProps=} props
 */
function cellText(text, props) {
  return ui.text(text, {
    size: 12.5,
    color: "text-base",
    noWrap: true,
    truncate: true,
    shrink: true,
    ...props,
  })
}

/**
 * `.lazers-kit-disclosure`: a bare chevron row, then `· count`. Not rendered when the count is
 * zero. Its content is built only while open.
 * @param {{key: string, label: string, count?: number, when?: boolean, open: boolean, onToggle: () => void, content: () => Child[]}} props
 */
function disclosure(props) {
  if (props.when === false || props.count === 0) return null
  return ui.col({ key: props.key, w: "full", minW: 0 }, [
    ui.row(
      {
        key: props.key + ":toggle",
        role: "button",
        label:
          props.label +
          (props.count === undefined ? "" : " · " + props.count) +
          (props.open ? ", expanded" : ", collapsed"),
        focusable: true,
        cursor: "pointer",
        h: metrics.disclosureHeight,
        gap: 8,
        align: "center",
        hoverGroup: true,
        onPress: props.onToggle,
      },
      [
        ui.icon(props.open ? "chevron-down" : "chevron-right", {
          size: 10,
          color: "text-weak",
          hoverGroupColor: "text-strong",
        }),
        ui.text(props.label, { size: metrics.disclosureText, color: "text-base", noWrap: true }),
        props.count === undefined
          ? null
          : ui.text("· " + props.count, {
              size: metrics.disclosureText,
              color: "text-weak",
              noWrap: true,
            }),
      ],
    ),
    props.open
      ? ui.col({ key: props.key + ":body", w: "full", minW: 0, pl: 18, pt: 4, pb: 8 }, [
          ...props.content(),
        ])
      : null,
  ])
}

/**
 * `.lazers-kit-ids`: label and value rows in mono with a copy control per value. Rows without a
 * value are omitted.
 * @param {{key: string, items: ReadonlyArray<{label: string, value?: string | null}>, copied?: string, onCopy: (label: string, value: string) => void}} props
 */
function identifiers(props) {
  const shown = props.items.filter((item) => item.value)
  if (shown.length === 0) return null
  const width = Math.max(...shown.map((item) => item.label.length)) * 6.6 + 4
  return ui.col(
    { key: props.key, w: "full", minW: 0 },
    shown.flatMap((item) => {
      const value = String(item.value)
      return [
        ui.row(
          { key: "id:" + item.label, w: "full", minW: 0, minH: 28, gap: 12, align: "center" },
          [
            ui.text(item.label, { size: 12, color: "text-weak", w: width, noWrap: true }),
            ui.text(value, {
              size: 11.5,
              mono: true,
              color: "text-strong",
              grow: 1,
              shrink: true,
              noWrap: true,
              truncate: true,
              selectable: true,
              help: value,
            }),
            ui.row(
              {
                key: "copy:" + item.label,
                role: "button",
                label: "Copy " + item.label,
                focusable: true,
                cursor: "pointer",
                h: 22,
                px: 6,
                radius: 4,
                align: "center",
                hover: "surface-hover",
                hoverGroup: true,
                onPress: () => props.onCopy(item.label, value),
              },
              [
                ui.text(props.copied === item.label ? "Copied" : "Copy", {
                  size: 11.5,
                  color: "text-weak",
                  hoverGroupColor: "text-strong",
                  noWrap: true,
                }),
              ],
            ),
          ],
        ),
        ui.divider({ key: "id-rule:" + item.label }),
      ]
    }),
  )
}

/**
 * `.lazers-callout`: the reason a worker is where it is, on a raised surface with a toned glyph.
 * @param {{key: string, icon: string, tone: string, text: string, children?: Child[]}} props
 */
function callout(props) {
  return ui.row(
    {
      key: props.key,
      role: "status",
      w: "full",
      minW: 0,
      gap: 10,
      px: 12,
      py: 10,
      radius: 8,
      align: "start",
      fill: "surface-1",
    },
    [
      ui.row({ w: 16, h: 20, center: true }, [
        ui.icon(props.icon, { size: 16, color: toneColor(props.tone) }),
      ]),
      ui.col({ grow: 1, minW: 0, w: 0, gap: 4 }, [
        ui.text(props.text, {
          size: 13,
          lineHeight: 19,
          color: "text-base",
          wrap: true,
          shrink: true,
        }),
        ...(props.children ?? []),
      ]),
    ],
  )
}

/** `.lazers-radar-note`: one weak sentence. @param {string} key @param {string} text */
function note(key, text) {
  return ui.text(text, {
    key,
    size: radar.note,
    lineHeight: 19,
    color: "text-weak",
    wrap: true,
    shrink: true,
    py: 8,
  })
}

/**
 * The Tasks ring glyphs (`src/tasks/state-glyph.tsx`): state marks on the host's 20-unit icon
 * grid, drawn at 16 points in the row's tone.
 * @param {string} glyph @param {Color} color @param {string=} key
 */
function ring(glyph, color, key) {
  // The 20-unit grid at 16 points: one unit is 0.8 points.
  const unit = 0.8
  /** @param {number} x @param {number} y @param {number} w @param {number} h @param {UiBoxProps=} props */
  const mark = (x, y, w, h, props) =>
    ui.box({
      pin: { left: x * unit, top: y * unit },
      w: w * unit,
      h: h * unit,
      fill: color,
      ...props,
    })
  /** @type {Child[]} */
  const marks = []
  if (glyph === "disc-check") marks.push(mark(1.75, 1.75, 16.5, 16.5, { radius: 8.25 * unit }))
  else
    marks.push(
      ui.box({
        pin: { left: 1.75 * unit, top: 1.75 * unit },
        w: 16.5 * unit,
        h: 16.5 * unit,
        radius: 8.25 * unit,
        border: color,
        borderWidth: 1.5 * unit,
        // The host draws no dashed ring; a proposed or away mark reads as a quieter one.
        opacity: glyph === "ring-dashed" ? 0.55 : 1,
      }),
    )
  if (glyph === "ring-progress")
    marks.push(mark(10, 5.5, 4.5, 9, { corners: [0, 4.5 * unit, 4.5 * unit, 0] }))
  else if (glyph === "ring-dot") marks.push(mark(7.5, 7.5, 5, 5, { radius: 2.5 * unit }))
  else if (glyph === "ring-pause") marks.push(mark(7.5, 7, 1.5, 6), mark(11, 7, 1.5, 6))
  else if (glyph === "ring-minus") marks.push(mark(6.75, 9.25, 6.5, 1.5))
  else if (glyph === "ring-clock")
    marks.push(
      mark(9.25, 6, 1.5, 4.75),
      mark(10, 9.25, 3.26, 1.5, { rotate: 32.5, origin: { x: 0, y: 0.5 } }),
    )
  else if (glyph === "ring-check" || glyph === "disc-check")
    marks.push(
      ui.row({ pin: { left: 0, top: 0 }, w: 16, h: 16, center: true }, [
        ui.icon("check", { size: 10, color: glyph === "disc-check" ? "bg-base" : color }),
      ]),
    )
  return ui.box({ key, w: 16, h: 16 }, marks)
}

/** Whether a task glyph is one of the ring marks rather than a host icon. */
const RING_GLYPHS = new Set([
  "ring",
  "ring-dot",
  "ring-progress",
  "ring-dashed",
  "ring-pause",
  "ring-minus",
  "ring-clock",
  "ring-check",
  "disc-check",
])
/** @param {string} glyph @param {Color} color @param {string=} key */
function glyph(glyph, color, key) {
  return RING_GLYPHS.has(glyph)
    ? ring(glyph, color, key)
    : ui.row({ key, w: 16, h: 16, center: true }, [ui.icon(glyph, { size: 16, color })])
}

/**
 * `.lazers-kit-lane`: a bare activity track. Quiet stretches collapse to 20 px hatched spans;
 * active segments share the rest by their duration; every mark and span carries its detail as a
 * tooltip. `segments` is `laneLayout`'s result.
 * @param {{key: string, label: string, segments: any[], width: number, ink: Color, clock: (offsetMs: number) => string}} props
 */
function activityLane(props) {
  const idleWidth = metrics.idleWidth
  // `.lazers-kit-lane` is 26 px with its two hairlines; the track between them is what is left.
  const trackHeight = metrics.laneHeight - 2
  const failedHeight = 16
  const segments = props.segments
  const idleCount = segments.filter((segment) => segment.kind === "idle").length
  const activeWidth = Math.max(0, props.width - idleCount * idleWidth)
  const activeSum =
    segments.reduce((sum, segment) => sum + (segment.kind === "active" ? segment.width : 0), 0) || 1
  /** @param {number} from @param {number} to */
  const range = (from, to) =>
    from === to ? props.clock(from) : props.clock(from) + " – " + props.clock(to)
  const ticks = segments.reduce(
    (sum, segment) =>
      sum +
      (segment.kind === "active"
        ? segment.marks.reduce(
            (/** @type {number} */ count, /** @type {any} */ mark) => count + mark.count,
            0,
          )
        : 0),
    0,
  )
  const idle = segments.flatMap((segment) =>
    segment.kind === "idle" ? ["idle " + String(segment.label).replace(/ idle$/, "")] : [],
  )
  return ui.col({ key: props.key, w: "full", minW: 0 }, [
    ui.divider(),
    ui.row(
      {
        key: props.key + ":track",
        role: "img",
        label: [props.label + ": " + ticks + " calls from " + props.clock(0), ...idle].join(", "),
        w: "full",
        h: trackHeight,
        fill: "surface-1",
        align: "center",
      },
      segments.map((segment, index) => {
        if (segment.kind === "idle") {
          const tip = segment.label + " · " + range(segment.startMs, segment.endMs)
          return ui.frame({
            key: "idle:" + index,
            w: idleWidth,
            h: "full",
            label: tip,
            help: tip,
            focusable: true,
            border: "border-weak",
            borderSides: [0, 1, 0, 1],
            angle: 135,
            gradient: [
              "surface-1",
              "border-base",
              "surface-1",
              "border-base",
              "surface-1",
              "border-base",
              "surface-1",
            ],
          })
        }
        const part = (segment.width * activeWidth) / activeSum
        return ui.box(
          { key: "active:" + index, w: part, h: trackHeight },
          segment.marks.map((/** @type {any} */ mark, /** @type {number} */ at) => {
            const tip =
              mark.count > 1
                ? mark.count +
                  " calls · " +
                  range(mark.fromMs, mark.toMs) +
                  (mark.failed ? " · includes a failure" : "") +
                  (mark.selected ? " · selected" : "")
                : [
                    "Call",
                    props.clock(mark.fromMs),
                    mark.failed ? "failed" : "",
                    mark.selected ? "selected" : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")
            const height = mark.failed ? failedHeight : metrics.tickHeight
            const selected = mark.selected === true
            return ui.row(
              {
                key: "mark:" + at,
                pin: {
                  left: Math.min(
                    Math.max(0, part - 5),
                    Math.max(0, (mark.left * part) / 100 - 2.5),
                  ),
                  top: (trackHeight - failedHeight) / 2,
                },
                w: 5,
                h: failedHeight,
                center: true,
                focusable: true,
                cursor: "pointer",
                hover: "surface-hover",
                label: tip,
                help: tip,
              },
              [
                ui.box({
                  w: metrics.tickWidth,
                  h: selected ? Math.min(failedHeight, height + 4) : height,
                  radius: 1,
                  fill: mark.failed ? "status-danger" : selected ? "text-strong" : props.ink,
                  ...(selected ? { border: "text-interactive", borderWidth: 1, radius: 2 } : {}),
                }),
              ],
            )
          }),
        )
      }),
    ),
    ui.divider(),
  ])
}

module.exports = {
  activityLane,
  callout,
  cellText,
  disclosure,
  glyph,
  identifiers,
  label,
  moreButton,
  note,
  ring,
  rows,
  section,
  statRow,
  textButton,
  toneColor,
  toolsHue,
}
