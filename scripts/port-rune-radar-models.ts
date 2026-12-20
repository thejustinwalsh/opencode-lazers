import { mkdtemp, rm } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { AttemptModel } from "../src/tasks/attempt-summary.ts"
import { writeRuneGeneratedFile } from "./rune-generated-file.ts"

const sourcePath = (name: string) => fileURLToPath(new URL(`../src/${name}.ts`, import.meta.url))
const radar = (name: string) => sourcePath(`radar/${name}`)
const liveView = radar("live-view")
const monitorModel = radar("monitor-model")
const monitorActivity = radar("monitor-activity")
const sessionIdentity = radar("session-identity")
const mapModel = radar("map-model")
const mapLayout = radar("map-layout")
const flowModel = radar("flow-model")
const flowWindow = radar("flow-window")
const flowLayout = radar("flow-layout")
const pulsePath = radar("pulse-path")
const workerPane = radar("worker-pane")
const workerHold = radar("worker-hold")
const detailsLane = sourcePath("details/lane")
const detailsFormat = sourcePath("details/format")
const attemptSummary = sourcePath("tasks/attempt-summary")
const trajectoryProjection = sourcePath("trajectory-panel/projection")
const panelStatus = sourcePath("panel-status")

// Keep this list explicit: it is the contract consumed by the native Radar adapter. Types are
// intentionally absent; the bundle must remain valid CommonJS for Rune's interpreter.
const entry = `
export { nextActivityWindow } from ${JSON.stringify(flowWindow)}
export {
  assembleLive,
} from ${JSON.stringify(liveView)}
export {
  sessionRole, sessionTask, sessionTaskTitle, sessionState, sessionTone, sessionGlyph,
  sessionModel, callStatusWord, flowPhase, sessionCallLines, sessionActivity, sessionGroups,
  scopedWorkload, monitorSegments, flowSegments, sessionActive, visibleSessions, idleSentence,
  nothingRunning, connectionChip, connectionStatus, clockTime, clockCompact, clockMinutes,
  formatDuration, formatAge, flowIcon, formatTimer, callSummary, callRow,
} from ${JSON.stringify(monitorModel)}
export { monitorActivity } from ${JSON.stringify(monitorActivity)}
export { radarSessionKey, radarSessionRef } from ${JSON.stringify(sessionIdentity)}
export {
  MAP_ITEMS_PER_GROUP, createRadarMap, relatedNodes, mapFacts, emptyGroupNote,
} from ${JSON.stringify(mapModel)}
export { fitText, layoutMap } from ${JSON.stringify(mapLayout)}
export {
  FEED_CAP, DEST_GROUPS, toolDestination, compactCount, edgeHeat, edgeWidth, edgeOpacity,
  abbreviateRole, createFlowModel, flowRelated, filterFeed, feedWhen, modelWhen, quietSentences,
} from ${JSON.stringify(flowModel)}
export { layoutFlow } from ${JSON.stringify(flowLayout)}
export { PULSE_SPEED, WirePath, spacingPx, pulsesOn, crossingMs } from ${JSON.stringify(pulsePath)}
export {
  toolName, callTarget, workerState, workerSignals, lastCall, recentCalls, idleText, workerStats,
  workerLane,
} from ${JSON.stringify(workerPane)}
export { assignedTaskView, isHeldWorker } from ${JSON.stringify(workerHold)}
export { laneLayout } from ${JSON.stringify(detailsLane)}
export { callsText, durationText } from ${JSON.stringify(detailsFormat)}
export { AttemptModel } from ${JSON.stringify(attemptSummary)}
export { panelStatus } from ${JSON.stringify(panelStatus)}
`

/**
 * Rune's interpreter has no \`globalThis\`, no arbitrary \`Symbol()\` and constructs only classes, so
 * zod cannot load there. The one schema the projections evaluate is the attempt policy's model: a
 * strict object of non-empty strings. This is that check without the library; the generator fails
 * when the canonical schema stops being exactly these fields.
 */
const attemptModelFields = { providerID: "required", id: "required", variant: "optional" } as const
const attemptModelShim = `
const fields = ${JSON.stringify(attemptModelFields)}
const text = (value) => typeof value === "string" && value.length > 0
export const AttemptModel = {
  safeParse(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return { success: false }
    const data = {}
    for (const key of Object.keys(value)) if (!(key in fields)) return { success: false }
    for (const key of Object.keys(fields)) {
      const cell = value[key]
      if (cell === undefined) {
        if (fields[key] === "required") return { success: false }
        continue
      }
      if (!text(cell)) return { success: false }
      data[key] = cell
    }
    return { success: true, data }
  },
}
`

function assertAttemptModelShim() {
  const shape = (AttemptModel as unknown as { shape: Record<string, unknown> }).shape
  if (Object.keys(shape).join() !== Object.keys(attemptModelFields).join())
    throw new Error("AttemptModel fields changed. Update the native Radar model check.")
  const probes: unknown[] = [
    { providerID: "p", id: "m" },
    { providerID: "p", id: "m", variant: "high" },
    { providerID: "p", id: "m", variant: "" },
    { providerID: "p", id: "m", variant: null },
    { providerID: "", id: "m" },
    { providerID: "p" },
    { providerID: "p", id: 3 },
    { providerID: "p", id: "m", extra: true },
    ["p", "m"],
    "p/m",
    null,
    undefined,
  ]
  const shim = new Function(
    `${attemptModelShim.replace("export const AttemptModel", "const AttemptModel")}\nreturn AttemptModel`,
  )() as { safeParse(value: unknown): { success: boolean; data?: unknown } }
  for (const probe of probes) {
    const expected = AttemptModel.safeParse(probe)
    const actual = shim.safeParse(probe)
    if (
      expected.success !== actual.success ||
      (expected.success && JSON.stringify(expected.data) !== JSON.stringify(actual.data))
    )
      throw new Error(
        `The native AttemptModel check disagrees with zod for ${JSON.stringify(probe)}`,
      )
  }
}

/** The pure formatters of the Trajectory projection, without the schemas declared beside them. */
async function trajectoryFormatters() {
  const source = await Bun.file(trajectoryProjection).text()
  const slice = (pattern: RegExp, name: string) => {
    const found = pattern.exec(source)?.[0]
    if (!found) throw new Error(`Trajectory projection no longer declares ${name}`)
    return found
  }
  return [
    slice(/^const SECOND = .*$/m, "SECOND"),
    slice(/^const MINUTE = .*$/m, "MINUTE"),
    slice(/^const HOUR = .*$/m, "HOUR"),
    slice(/^export function durationText\([\s\S]*?^}$/m, "durationText"),
    slice(/^export function compactCount\([\s\S]*?^}$/m, "compactCount"),
  ].join("\n")
}

/** Constructs Rune's interpreter rejects when a module loads or first runs. */
const unsupported: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bglobalThis\b/, "globalThis"],
  [/\bSymbol\s*\(/, "Symbol()"],
  [/\bIntl\b/, "Intl"],
  [/\bimport\s|require\(["'](?:@opencode|zod|bun:)/, "a host or package import"],
  [/node_modules\/zod\//, "zod"],
]

assertAttemptModelShim()
const formatters = await trajectoryFormatters()
const destination = fileURLToPath(new URL("../desktop/rune/radar-models.js", import.meta.url))
const scratch = await mkdtemp(join(tmpdir(), "lazers-rune-radar-models-"))
try {
  const entryPath = join(scratch, "entry.ts")
  await Bun.write(entryPath, entry)
  const result = await Bun.build({
    entrypoints: [entryPath],
    outdir: scratch,
    packages: "bundle",
    format: "cjs",
    target: "browser",
    minify: false,
    sourcemap: "none",
    plugins: [
      {
        name: "rune-radar-models",
        setup(build) {
          build.onLoad({ filter: /\.ts$/ }, async (args) => {
            if (args.path === attemptSummary) return { contents: attemptModelShim, loader: "js" }
            if (args.path === trajectoryProjection) return { contents: formatters, loader: "ts" }
            return undefined
          })
        },
      },
    ],
  })
  if (!result.success) throw new Error(result.logs.map((log) => log.message).join("\n"))
  // Bun annotates the bundle with the temporary entry path. Remove that path so `--check` is
  // stable across runs and generated bytes only change when canonical Radar sources change.
  const output = (await result.outputs[0]!.text()).replace(/^\/\/ .*\/entry\.ts\n/m, "")
  for (const [pattern, name] of unsupported)
    if (pattern.test(output)) throw new Error(`Radar native bundle retained ${name}`)
  await writeRuneGeneratedFile(
    destination,
    `// @ts-nocheck
// Generated by scripts/port-rune-radar-models.ts from canonical Radar projections and layouts.
${output}
`,
  )
} finally {
  await rm(scratch, { recursive: true, force: true })
}
