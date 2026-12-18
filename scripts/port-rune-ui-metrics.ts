import { fileURLToPath } from "node:url"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"

// A port uses explicit mappings from a native node to the shipped CSS selector.
// CSS values that depend on responsive state or the DOM remain adapter decisions.
const surfaces = {
  planning: [
    "src/planning/panel.css",
    {
      body: [".lz-plan", "font-size"],
      sectionGap: [".lz-plan", "gap"],
      title: [".lz-plan-title", "font-size"],
      chip: [".lz-plan-chip", "font-size"],
      sectionLabel: [".lz-plan-section > h3", "font-size"],
    },
  ],
  models: [
    "src/models/comparison-panel.css",
    {
      title: [".lazers-models-title-row h2", "font-size"],
      titleHeight: [".lazers-models-title-row", "min-height"],
      tab: [".lazers-models-tabs button", "font-size"],
      tabHeight: [".lazers-models-tabs button", "min-height"],
      tabGap: [".lazers-models-tabs", "gap"],
      chipHeight: [".lazers-models-chip button", "height"],
      chip: [".lazers-models-chip button", "font-size"],
      warning: [".lazers-models-warning-details", "font-size"],
      assignmentRow: [".lazers-models-assignment-row", "min-height"],
      assignmentGap: [".lazers-models-assignment-row", "gap"],
      assignmentRadius: [".lazers-models-assignment-row", "border-radius"],
      assignmentTitle: [".lazers-models-assignment-row strong", "font-size"],
      assignmentRoute: [".lazers-models-assignment-route", "font-size"],
      assignmentPersonaIndent: [".lazers-models-assignment-row[data-persona-row]", "padding-left"],
      editorGap: [".lazers-models-assignment-editor", "gap"],
      editorFieldGap: [".lazers-models-assignment-fields", "gap"],
      segmentedHeight: [".lazers-models-segmented button", "min-height"],
      segmentedText: [".lazers-models-segmented button", "font-size"],
      chartTick: [".lazers-chart-tick", "font-size"],
      chartLabel: [".lazers-chart-label", "font-size"],
      chartTitle: [".lazers-chart-title", "font-size"],
    },
  ],
  radar: [
    "src/radar/panel.css",
    {
      body: [".lazers-radar", "font-size"],
      pickerHeight: [".lazers-radar-picker button", "min-height"],
      picker: [".lazers-radar-picker button", "font-size"],
      note: [".lazers-radar-note", "font-size"],
      activityGap: [".lazers-radar-monitor-activity", "gap"],
      headerGap: [".lazers-radar-header", "gap"],
      viewHeight: [".lazers-radar-views button", "min-height"],
      viewRadius: [".lazers-radar-views", "border-radius"],
      sessionHeight: [".lazers-radar-session-main", "min-height"],
      sessionRadius: [".lazers-radar-session-main", "border-radius"],
      sessionIcon: [".lazers-radar-session-icon", "width"],
      sessionModel: [".lazers-radar-session-model", "font-size"],
      sessionWhen: [".lazers-radar-session-when", "font-size"],
      sessionRole: [".lazers-radar-session-main", "font-size"],
      inspectorTab: [".lazers-radar-inspector-tabs button", "min-height"],
      nodeTitle: [".lazers-radar-node-title", "font-size"],
      nodeSub: [".lazers-radar-node-sub", "font-size"],
      title: [".lazers-radar-header h2", "font-size"],
      connection: [".lazers-radar-connection", "font-size"],
      connectionDot: [".lazers-radar-connection-dot", "width"],
      summary: [".lazers-radar-summary", "font-size"],
      sessionGap: [".lazers-radar-session-main", "gap"],
      sessionRef: [".lazers-radar-session-ref", "font-size"],
      sessionAge: [".lazers-radar-session-age", "font-size"],
      callHeight: [".lazers-radar-call", "min-height"],
      call: [".lazers-radar-call code", "font-size"],
      callGap: [".lazers-radar-call", "gap"],
      idleTitle: [".lazers-radar-idle h3", "font-size"],
      idleText: [".lazers-radar-idle p", "font-size"],
      messageHeight: [".lazers-radar-messages li", "min-height"],
      inspectorGap: [".lazers-radar-monitor-inspector", "gap"],
      lastCall: [".lazers-radar-last-call", "font-size"],
      lastCallLabel: [".lazers-radar-last-call-label", "font-size"],
      flowText: [".lazers-radar-flowcanvas text", "font-size"],
      flowGroup: [".lazers-radar-flowcanvas .lazers-radar-flow-group", "font-size"],
      flowTitle: [".lazers-radar-flowcanvas .lazers-radar-flow-title", "font-size"],
      flowRef: [".lazers-radar-flowcanvas .lazers-radar-flow-ref", "font-size"],
      flowDoing: [".lazers-radar-flowcanvas .lazers-radar-flow-doing", "font-size"],
      flowSink: [".lazers-radar-flowcanvas .lazers-radar-flow-sink", "font-size"],
      flowCount: [".lazers-radar-flowcanvas .lazers-radar-flow-count", "font-size"],
      flowTab: [".lazers-radar-flow-tabs", "font-size"],
      flowTabGap: [".lazers-radar-flow-tabs", "gap"],
      flowTabHeight: ['.lazers-radar-flow-tabs > button[role="tab"]', "min-height"],
      flowWindow: [".lazers-radar-flow-window", "font-size"],
      flowNote: [".lazers-radar-flow-note", "font-size"],
      feedRow: [".lazers-radar-feed-row", "height"],
      feed: [".lazers-radar-feed-row", "font-size"],
      feedGap: [".lazers-radar-feed-row", "column-gap"],
      feedWhen: [".lazers-radar-feed-when", "font-size"],
      feedDetail: [".lazers-radar-feed-detail", "font-size"],
      feedSwatch: [".lazers-radar-feed-dest i", "width"],
      modelRadius: [".lazers-radar-model", "border-radius"],
      modelTitle: [".lazers-radar-model-title", "font-size"],
      modelWhen: [".lazers-radar-model-when", "font-size"],
      modelFigure: [".lazers-radar-model-grid", "font-size"],
      modelCaption: [".lazers-radar-model-grid small", "font-size"],
      modelBar: [".lazers-radar-model-bar", "height"],
    },
  ],
  trajectory: [
    "src/trajectory-panel/panel.css",
    {
      body: [".lazers-trajectory", "font-size"],
      mono: [".lazers-trajectory-mono", "font-size"],
      title: [".lazers-trajectory-panel-title", "font-size"],
      titleHeight: ['.lazers-trajectory-line1[data-line="title"]', "min-height"],
      controlHeight: [".lazers-trajectory-button", "height"],
      control: [".lazers-trajectory-button", "font-size"],
      state: [".lazers-trajectory-state", "font-size"],
    },
  ],
  review: [
    "src/code-review/ui/panel.css",
    {
      body: [".lz-review", "font-size"],
      titleHeight: [".lz-review-title-row", "min-height"],
      reference: [".lz-review-reference", "font-size"],
      fileToggleHeight: [".lz-review-files-toggle", "height"],
      fileToggle: [".lz-review-files-toggle", "font-size"],
    },
  ],
  dashboard: [
    "src/dashboard/style.css",
    {
      tabHeight: [".lazers-dashboard-tabs > button", "min-height"],
      title: [".lazers-dashboard h2", "font-size"],
      small: [".lazers-dashboard small", "font-size"],
    },
  ],
} as const

/** Read a single explicit CSS dimension, failing on missing or ambiguous values. */
export function measure(css: string, selector: string, property: string) {
  const declaration = new RegExp(`(?:^|[;\\s])${property}:\\s*([0-9.]+)px\\s*(?:;|$)`, "g")
  const values = new Set(
    css
      .split(`${selector} {`)
      .slice(1)
      .flatMap((part) => [...(part.split("}")[0] ?? "").matchAll(declaration)])
      .map((match) => Number(match[1])),
  )
  if (values.size !== 1) throw new Error(`Missing or ambiguous ${selector} ${property}`)
  return [...values][0]!
}

async function main() {
  const metrics: Record<string, Record<string, number>> = {}
  for (const [surface, [source, dimensions]] of Object.entries(surfaces)) {
    const css = await Bun.file(new URL(`../${source}`, import.meta.url)).text()
    metrics[surface] = Object.fromEntries(
      Object.entries(dimensions).map(([name, [selector, property]]) => [
        name,
        measure(css, selector, property),
      ]),
    )
  }
  const destination = fileURLToPath(new URL("../desktop/rune/ui-metrics.js", import.meta.url))
  const scratch = await mkdtemp(join(tmpdir(), "lazers-rune-ui-metrics-"))
  try {
    const staged = join(scratch, "ui-metrics.js")
    await Bun.write(
      staged,
      `// Generated by scripts/port-rune-ui-metrics.ts from shipped Solid CSS.\nmodule.exports = ${JSON.stringify(metrics, null, 2)}\n`,
    )
    const formatter = Bun.spawn([process.execPath, "fmt", staged], {
      stdout: "inherit",
      stderr: "inherit",
    })
    if ((await formatter.exited) !== 0) throw new Error("Could not format native UI measurements")
    const generated = await Bun.file(staged).text()
    if (process.argv.includes("--check")) {
      if (generated !== (await Bun.file(destination).text()))
        throw new Error("Run bun scripts/port-rune-ui-metrics.ts to refresh native UI measurements")
    } else await Bun.write(destination, generated)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) await main()
