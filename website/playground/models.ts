import { cp, mkdir, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

const source = resolve(import.meta.dir, "../../desktop/rune")

/** Stage the shipped Agents/Models panel. In offline mode only the host adapters are replaced;
 * the panel, chart layout, metrics and theme-facing Rune code remain production modules. */
export async function stage(dest: string) {
  const target = resolve(dest)
  await mkdir(target, { recursive: true })
  for (const file of [
    "plugin.toml",
    "models.js",
    "models-sources.js",
    "model-chart-layout.js",
    "radar-sources.js",
    "ui-metrics.js",
    "icons",
  ])
    await cp(resolve(source, file), resolve(target, file), { recursive: true })

  await writeFile(resolve(target, "models-state.js"), "module.exports={demo:null,}\n")
  await writeFile(
    resolve(target, "models-fixture.js"),
    await readFile(resolve(import.meta.dir, "models-fixture.js"), "utf8"),
  )
  const stream = "module.exports = require('./models-fixture')\n"
  await writeFile(resolve(target, "radar-streams.js"), stream)

  let models = await readFile(resolve(target, "models.js"), "utf8")
  const replace = (anchor: string, value: string) => {
    if (!models.includes(anchor)) throw new Error(`Models integration changed: ${anchor}`)
    models = models.replace(anchor, value)
  }
  replace(
    "const { Layout, Menu, Models, Server, Sessions, Theme } = ctx.services",
    'const { Layout, Menu, Models, Server, Sessions, Theme } = ctx.services\n  let demoPrevious = ""',
  )
  const rpcAnchor = "const result = await Server.RpcAsync("
  if (!models.includes(rpcAnchor)) throw new Error(`Models integration changed: ${rpcAnchor}`)
  models = models.replace(
    'const { createRadarStreamManager } = require("./radar-streams")',
    'const { createRadarStreamManager } = require("./radar-streams")\nconst demoState = require("./models-state")',
  )
  models = models.replace(
    '    onStreamChange(points, "models.points")\n  }',
    '    onStreamChange(points, "models.points")\n    const selectedID = demoState.demo?.selected\n    selectedComparison = selectedID ? points.find(row=>row.configuration_id===selectedID)?.point : undefined\n  }',
  )
  models = models.replaceAll(rpcAnchor, "const result = await require('./models-fixture').rpc(")
  replace(
    "const session = Sessions.Routed()",
    'const session = {id:props.sessionId,serverId:"demo",directory:"/workspace/lazers-demo"}',
  )
  replace(
    "render: (/** @type {any} */ view, /** @type {any} */ props) => {\n      if (typeof props.width",
    'render: (/** @type {any} */ view, /** @type {any} */ props) => {\n      if (props.demo && props.demo !== demoPrevious) {\n        demoPrevious = props.demo\n          require("./models-fixture").setDemo(JSON.parse(props.demo))\n          const action = demoState.demo || {}\n          if (action.tab === "assignments" || action.tab === "compare") tab = action.tab\n        target = {id: props.sessionId, server: "demo", directory: "/workspace/lazers-demo"}\n        task.defer(() => void read())\n      }\n      if (typeof props.width',
  )
  models = models.replace(
    'if (action.tab === "assignments" || action.tab === "compare") tab = action.tab',
    'if (action.tab === "assignments" || action.tab === "compare") tab = action.tab\n          if (["observed", "projected", "benchmark"].includes(action.compareMode)) compareMode = action.compareMode',
  )
  await writeFile(resolve(target, "models.js"), models)
}
export function register() {
  return "registerModels(ctx)"
}
