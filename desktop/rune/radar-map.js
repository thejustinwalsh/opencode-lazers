// @ts-check

const ui = require("@opencode/ui")
const metrics = require("./ui-metrics").radar

/**
 * The Map canvas (`src/radar/map-view.tsx`): the compact org tree placed by the canonical
 * `layoutMap`, drawn with pinned boxes where the Solid view drew one SVG.
 *
 * ```
 * layoutMap ─► nodes (x, y, width, height) ─► a bordered box each, its two lines of text pinned
 *           ─► edges ("M x y V y H x V y") ─► one 1 pt box per straight run
 * ```
 *
 * Every edge of the layout is a run of vertical and horizontal lines, so the boxes are the same
 * geometry, not an approximation of it.
 */

/** @typedef {import("@opencode/ui").Color} Color */

/** `.lazers-radar-edge[data-tone]` and `.lazers-radar-node[data-tone] .lazers-radar-node-box`. */
/** @type {Record<string, Color>} */
const TONE = {
  weak: "border-base",
  active: "text-interactive",
  failed: "status-danger",
  attention: "status-warning",
}
/** Stronger tones draw last, over the quiet ones they share a rail with. */
/** @type {Record<string, number>} */
const TONE_ORDER = { weak: 0, attention: 1, active: 2, failed: 3 }
const STROKE = 1
const DIM = 0.35

/**
 * The straight runs of an edge path. `layoutMap` writes only `M`, `V` and `H`.
 * @param {string} d
 * @returns {Array<{x1: number, y1: number, x2: number, y2: number}>}
 */
function runsOf(d) {
  /** @type {Array<{x1: number, y1: number, x2: number, y2: number}>} */
  const runs = []
  let x = 0
  let y = 0
  for (const match of d.matchAll(/([MVH])\s*(-?[\d.]+)(?:[\s,]+(-?[\d.]+))?/g)) {
    const first = Number(match[2])
    if (match[1] === "M") {
      x = first
      y = Number(match[3])
    } else if (match[1] === "V") {
      runs.push({ x1: x, y1: y, x2: x, y2: first })
      y = first
    } else {
      runs.push({ x1: x, y1: y, x2: first, y2: y })
      x = first
    }
  }
  return runs
}

/**
 * @param {{models: any, map: any, width: number, selectedID: string | null, reducedMotion: boolean, onSelect: (id: string) => void}} props
 */
function renderRadarMap(props) {
  const m = props.models
  const layout = m.layoutMap(props.map, props.width)
  const related = m.relatedNodes(props.map, props.selectedID)
  /** @param {string} id */
  const dim = (id) => related !== undefined && !related.has(id)
  const scale = layout.scale
  /** @type {UiNode[]} */
  const children = []

  const edges = layout.edges.toSorted(
    (/** @type {any} */ left, /** @type {any} */ right) =>
      TONE_ORDER[left.tone] - TONE_ORDER[right.tone],
  )
  for (const edge of edges) {
    const runs = runsOf(edge.d)
    const faded = dim(edge.to) || dim(edge.from)
    runs.forEach((run, index) => {
      const vertical = run.x1 === run.x2
      // A run that meets another covers the corner they share, as a mitred stroke does.
      const lead = index > 0 ? STROKE / 2 : 0
      const tail = index < runs.length - 1 ? STROKE / 2 : 0
      const from = vertical ? Math.min(run.y1, run.y2) : Math.min(run.x1, run.x2)
      const to = vertical ? Math.max(run.y1, run.y2) : Math.max(run.x1, run.x2)
      const forward = vertical ? run.y2 >= run.y1 : run.x2 >= run.x1
      const start = from - (forward ? lead : tail)
      const length = to - from + lead + tail
      if (length <= 0) return
      children.push(
        ui.box({
          key: "map-edge:" + edge.id + ":" + index,
          pin: vertical
            ? { left: run.x1 - STROKE / 2, top: start }
            : { left: start, top: run.y1 - STROKE / 2 },
          w: vertical ? STROKE : length,
          h: vertical ? length : STROKE,
          fill: TONE[edge.tone] ?? TONE.weak,
          opacity: faded ? DIM : 1,
        }),
      )
    })
  }

  for (const node of layout.nodes) {
    const selected = props.selectedID === node.id
    const faded = dim(node.id)
    const tone = TONE[node.tone] ?? TONE.weak
    // `.lazers-radar-node-pulse`: a ring that fades out from a running node. The host loops
    // opacity, not scale, so the ring holds the middle of the original's growth.
    if (node.running && !props.reducedMotion)
      children.push(
        ui.box(
          {
            key: "map-pulse:" + node.id,
            pin: { left: node.x - node.width * 0.025, top: node.y - node.height * 0.075 },
            w: node.width * 1.05,
            h: node.height * 1.15,
            opacity: faded ? 0.55 * DIM : 0.55,
          },
          [
            ui.box({
              w: "full",
              h: "full",
              radius: 9 + node.height * 0.075,
              border: "text-interactive",
              borderWidth: 1,
              loop: "blink:2.6:0",
            }),
          ],
        ),
      )
    const title = m.fitText(node.title, node.width, metrics.nodeTitle * scale)
    children.push(
      ui.box(
        {
          key: "map-node:" + node.id,
          pin: { left: node.x, top: node.y },
          w: node.width,
          h: node.height,
          radius: 9,
          fill: "surface-1",
          hover: "surface-hover",
          hoverTransition: "instant",
          border: tone,
          borderWidth: selected ? 2 : 1,
          opacity: faded ? DIM : 1,
          role: "button",
          label: [node.title, node.sub].filter(Boolean).join(", ") + (selected ? ", selected" : ""),
          focusable: true,
          cursor: "pointer",
          onPress: () => props.onSelect(node.id),
        },
        [
          ui.text(title, {
            pin: { left: 0, top: (node.sub ? 4.4 : 10.4) * scale },
            w: node.width,
            size: metrics.nodeTitle * scale,
            lineHeight: 16 * scale,
            weight: "medium",
            color: "text-strong",
            textAlign: "center",
            noWrap: true,
          }),
          node.sub
            ? ui.text(m.fitText(node.sub, node.width, metrics.nodeSub * scale), {
                pin: { left: 0, top: 19.5 * scale },
                w: node.width,
                size: metrics.nodeSub * scale,
                lineHeight: 13 * scale,
                color: "text-weak",
                textAlign: "center",
                noWrap: true,
              })
            : null,
        ],
      ),
    )
  }

  return ui.col({ key: "radar-orgmap", w: "full", minW: 0, pt: 4, pb: 12 }, [
    ui.box(
      {
        key: "radar-orgmap-canvas",
        role: "group",
        label: "Radar map",
        w: layout.width,
        h: layout.height,
      },
      children,
    ),
  ])
}

module.exports = { renderRadarMap, runsOf }
