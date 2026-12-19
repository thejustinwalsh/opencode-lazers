// @ts-check

const ui = require("@opencode/ui")
const metrics = require("./ui-metrics").radar

/**
 * The Map canvas (`src/radar/map-view.tsx`): the compact org tree placed by the canonical
 * `layoutMap`, drawn with pinned boxes where the Solid view drew one SVG.
 *
 * ```
 * layoutMap ─► nodes (x, y, width, height) ─► a bordered box each, its two lines of text pinned
 *           ─► edges ("M x y V y H x V y") ─► native canvas paths
 * ```
 *
 * The host draws the canonical edge paths directly.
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
 * Keep edge paint in a few canvas layers. Canvas operations share their node opacity, while the
 * map dims unrelated branches during selection.
 * @param {Array<{edge: any, color: Color, opacity: number}>} edges
 * @param {number} width @param {number} height
 * @returns {UiNode[]}
 */
function edgeLayers(edges, width, height) {
  /** @type {Map<string, {color: Color, opacity: number, shapes: any[]}>} */
  const layers = new Map()
  for (const item of edges) {
    const opacity = Math.max(0, Math.min(1, item.opacity))
    const key = item.color + ":" + opacity.toFixed(3)
    let layer = layers.get(key)
    if (!layer) {
      layer = { color: item.color, opacity, shapes: [] }
      layers.set(key, layer)
    }
    layer.shapes.push({
      kind: "path",
      d: item.edge.d,
      stroke: layer.color,
      strokeWidth: STROKE,
      cap: "round",
      join: "round",
    })
  }
  return [...layers.values()].map((layer, index) =>
    ui.canvas({
      key: "radar-map-paths:" + index,
      pin: { left: 0, top: 0 },
      w: width,
      h: height,
      viewBox: [width, height],
      opacity: layer.opacity,
      shapes: layer.shapes,
      label: "Radar map connectors",
    }),
  )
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
  /** @type {Array<{edge: any, color: Color, opacity: number}>} */
  const edgePaint = []
  for (const edge of edges) {
    const faded = dim(edge.to) || dim(edge.from)
    edgePaint.push({
      edge,
      color: TONE[edge.tone] ?? TONE.weak,
      opacity: faded ? DIM : 1,
    })
  }
  children.push(...edgeLayers(edgePaint, layout.width, layout.height))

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

module.exports = { renderRadarMap }
