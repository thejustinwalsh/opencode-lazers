import { cp, mkdir, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

const source = resolve(import.meta.dir, "../../desktop/rune")

/** Stage the shipped Radar surface and its offline stream adapter. */
export async function stage(dest: string) {
  await mkdir(dest, { recursive: true })
  for (const file of [
    "plugin.toml",
    "radar.js",
    "radar-flow.js",
    "radar-inspector.js",
    "radar-kit.js",
    "radar-map.js",
    "radar-models.js",
    "radar-monitor-data.js",
    "radar-monitor.js",
    "radar-pane-data.js",
    "radar-sources.js",
    "radar-pulses.wgsl",
    "tasks-controls.js",
    "ui-metrics.js",
    "icons",
  ])
    await cp(resolve(source, file), resolve(dest, file), { recursive: true })
  await writeFile(
    resolve(dest, "radar-fixture.js"),
    await readFile(resolve(import.meta.dir, "radar-fixture.js"), "utf8"),
  )
  const monitor = resolve(dest, "radar-monitor-data.js")
  await writeFile(
    monitor,
    (await readFile(monitor, "utf8")).replaceAll("Date.now()", 'require("./radar-fixture").now()'),
  )
  let radar = await readFile(resolve(dest, "radar.js"), "utf8")
  radar = radar.replace(
    'const { createRadarStreamManager } = require("./radar-streams")',
    'const { createRadarStreamManager, setRadarDemo } = require("./radar-fixture")',
  )
  radar = radar.replace(
    "const changed = ctx.CreateSignal()",
    'const changed = ctx.CreateSignal()\n  let demoPrevious = ""\n  let demoChapter = ""\n  let demoNow = 0\n  let demoViewOverride\n  const setDemo = (value) => { demoChapter = value?.chapter ?? ""; demoNow = Number(value?.now) || 0; now=demoNow; if (value?.reset) demoViewOverride = undefined; setRadarDemo(value); changed.Fire() }',
  )
  radar = radar.replace(
    "const session = Sessions.Routed()",
    'const session = {id:props.sessionId,serverId:"demo",directory:"/workspace/lazers-demo"}',
  )
  radar = radar.replace(
    "  function viewMode() {",
    '  function viewMode() {\n    if (demoViewOverride) return demoViewOverride\n    if (demoChapter === "start") return "flow"\n    if (demoChapter === "finish") return "map"\n    if (demoChapter) return "monitor"',
  )
  radar = radar.replace(
    "  function changeView(next) {",
    "  function changeView(next) {\n    demoViewOverride = next",
  )

  radar = radar.replace(
    "const saved = prefs().details?.[which]",
    'const saved = prefs().details?.[which] ?? (which === "flow" ? {open:true,size:0.31} : undefined)',
  )
  radar = radar.replace("      now = Date.now()", "      now = demoNow || Date.now()")
  radar = radar.replace(
    "render: (view, props) => {\n      // The panel reads for the session it shows.",
    "render: (view, props) => {\n      if (props.demo && props.demo !== demoPrevious) {\n        demoPrevious = props.demo\n        try { setDemo(JSON.parse(props.demo)) } catch (cause) { modelsError = cause instanceof Error ? cause.message : String(cause); changed.Fire() }\n      }\n      // The panel reads for the session it shows.",
  )
  await writeFile(resolve(dest, "radar.js"), radar)
}
export function register() {
  return 'require("./radar").registerRadar(ctx)'
}
