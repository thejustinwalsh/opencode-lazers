// Stage a throwaway, read-only Tasks plugin. Only the host and tutorial inputs change.
import { cp, mkdir, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
const dest = resolve(process.argv[2]!)
const source = resolve(import.meta.dir, "../../desktop/rune")
await mkdir(dest, { recursive: true })
for (const file of [
  "plugin.toml",
  "tasks.js",
  "project-link.js",
  "task-detail.js",
  "tasks-controls.js",
  "task-trajectory.js",
  "tasks-list.js",
  "ui-metrics.js",
  "icons",
])
  await cp(resolve(source, file), resolve(dest, file), { recursive: true })
await writeFile(
  resolve(dest, "init.js"),
  `const plugin = require("@opencode/plugin")
const { registerTasks } = require("./tasks")
module.exports = plugin.defineWindow((ctx) => { registerTasks(ctx) })
`,
)
let js = await readFile(resolve(source, "tasks.js"), "utf8")
function replace(anchor: string, value: string) {
  if (js.split(anchor).length !== 2) throw Error("Tasks integration changed: " + anchor)
  js = js.replace(anchor, value)
}
replace(
  "const session = Sessions.Routed()",
  'const session = {id:props.sessionId,serverId:"demo",directory:"/workspace/lazers-demo"}',
)
replace(
  "ctx.AddPanel({",
  `let previous = ""
  ctx.AddPanel({`,
)
replace(
  "if (props.active && target?.id !== props.sessionId) task.defer(() => activate(props))",
  `if (props.demo && props.demo !== previous) {
        previous = props.demo
        const action = JSON.parse(previous)
        task.defer(() => {
          if (action.reset) {
            search.SetText("")
            searchOpen = false
            scopeMode = "session"
            selectedStates = ["open"]
            selectedStateLabel = "Open"
            expandedSections.clear()
            inspectorRatio = 0.55
          }
          inspectorOpen = action.inspect
          selectedID = action.id
          target = {id:props.sessionId,server:"demo",directory:"/workspace/lazers-demo"}
          return read()
        })
      } else if (props.active && target?.id !== props.sessionId) task.defer(() => activate(props))`,
)
if (process.argv[3] && !process.argv[3].includes(":")) {
  const entry = resolve(dest, "init.js")
  await writeFile(
    entry,
    (await readFile(entry, "utf8")).replace(
      "registerTasks(ctx) }",
      'registerTasks(ctx); task.delay(0.25, () => ctx.services.Layout.OpenPanel("tasks")) }',
    ),
  )
  replace("let inspectorOpen = false", "let inspectorOpen = true")
  const data = JSON.parse(await readFile(process.argv[3], "utf8"))
  replace(
    'const result = await Server.RpcAsync("lazers.tasks", method, input, {',
    `const result = await fixture(method, input, {`,
  )
  js +=
    "\nconst sample = " +
    JSON.stringify(data) +
    '\nfunction fixture(method,input){return {ok:true,json:{output:method==="nativeList"?sample.list:sample.details[input.taskID]}}}\n'
}
await writeFile(resolve(dest, "tasks.js"), js)

import * as radar from "./radar"
import * as trajectory from "./trajectory"
import * as models from "./models"
import * as review from "./review"
if (!process.argv[3] || process.argv[3].includes(":")) {
  const panels = [radar, trajectory, models, review]
  for (const panel of panels) await panel.stage(dest)
  const start = js.indexOf("const openTrajectory = registerTaskTrajectory(")
  const end = js.indexOf("function invalidate()", start)
  if (start < 0 || end < 0) throw Error("Task trajectory binding changed")
  await writeFile(
    resolve(dest, "tasks.js"),
    js.slice(0, start) + "const openTrajectory=()=>{}\n" + js.slice(end),
  )
  await writeFile(
    resolve(dest, "init.js"),
    `const plugin = require("@opencode/plugin")
const {registerTasks}=require("./tasks")
const {registerModels}=require("./models")
const {registerTaskTrajectory}=require("./task-trajectory")
module.exports=plugin.defineWindow(ctx=>{
registerTasks(ctx)
${panels.map((p) => "{\n" + p.register() + "\n}").join("\n")}
})
`,
  )
}

// Use identical offline inputs for native OpenCode snapshots. The browser
// supplies these via the panel props bridge on each change of chapter.
const preview = process.argv[3]?.includes(":") ? process.argv[3] : undefined
if (preview) {
  const [id, chapter] = preview.split(":")
  if (!id || !["trajectory", "models", "radar"].includes(id)) throw Error("Unknown preview panel")
  const story = await Bun.file(
    resolve(import.meta.dir, `../public/demo/stories/${id}.rune.json`),
  ).json()
  const start = story.chapters.find((c: { name: string }) => c.name === chapter)?.at
  const value = story.steps.find((s: { at: number }) => s.at === start)?.rune
  if (!value) throw Error("Unknown preview chapter")
  const file = resolve(dest, id === "trajectory" ? "task-trajectory.js" : id + ".js")
  const raw = await readFile(file, "utf8")
  if (!raw.includes("props.demo")) throw Error("Missing demo binding")
  await writeFile(
    file,
    "const snapshot=" +
      JSON.stringify(JSON.stringify({ ...value, reset: true })) +
      "\n" +
      (id === "trajectory"
        ? raw.replaceAll(
            '({id:"ses-demo",serverId:"demo",directory:"/workspace/lazers-demo"})',
            "Sessions.Routed()",
          )
        : raw.replaceAll("props.sessionId", '"ses-demo"')
      ).replaceAll("props.demo", "snapshot"),
  )
  const entry = resolve(dest, "init.js")
  await writeFile(
    entry,
    (await readFile(entry, "utf8")).replace(
      "registerTasks(ctx)",
      `task.delay(0.25,()=>ctx.services.Layout.OpenPanel("${id}"))`,
    ),
  )
}
