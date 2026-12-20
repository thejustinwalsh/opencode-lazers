import { cp, mkdir, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

/** Stage the shipped Trajectory panel into the throwaway browser/native playground. */
export async function stage(dest: string) {
  const target = resolve(dest)
  const source = resolve(import.meta.dir, "../../desktop/rune")
  await mkdir(target, { recursive: true })
  for (const file of ["plugin.toml", "task-trajectory.js", "ui-metrics.js", "icons"])
    await cp(resolve(source, file), resolve(target, file), { recursive: true })
  await writeFile(resolve(target, "trajectory-state.js"), "module.exports = { value: undefined }\n")

  let js = await readFile(resolve(source, "task-trajectory.js"), "utf8")
  const replace = (anchor: string, value: string) => {
    if (js.split(anchor).length !== 2) throw new Error(`Trajectory integration changed: ${anchor}`)
    js = js.replace(anchor, value)
  }
  replace(
    "const { Layout, Tabs, I18n, Sessions, Server, Workspace } = ctx.services",
    'const { Layout, Tabs, I18n, Sessions, Server, Workspace } = ctx.services\n  let demoPrevious = ""',
  )
  js = js.replaceAll(
    "Sessions.Routed()",
    '({id:"ses-demo",serverId:"demo",directory:"/workspace/lazers-demo"})',
  )
  js = js.replaceAll('Layout.OpenPanel("trajectory", { sessionId: scope.id })', "")
  replace(
    'render: (view, props) =>\n      view.Memo("task-trajectory:" + props.sessionId, changed.Version() + ":" + props.width, () => {',
    `render: (view, props) => {
      if (props.demo && props.demo !== demoPrevious) {
        demoPrevious = props.demo
        try {
          const action = JSON.parse(props.demo)
          require("./trajectory-state").value = action
          task.defer(() => {
            if (action.reset) { target = undefined; page = undefined; browseItems = []; cursors = [] }
            if (action.taskID) {
              const scope = browseSession()
              const detail = require("./trajectory-state").value?.responses?.nativeDetail
              if (scope && detail?.status === "found" && detail.task?.id === action.taskID) {
                target = { scope, detail }
                page = undefined
                cursors = []
                selectedID = ""
                filter = action.filter || "all"
                timelineZoom = action.timelineZoom || 1
                expanded = false
                browseItems = []
                void read([])
              } else void selectBrowserTask({ taskID: action.taskID })
            } else {browseScope=action.scope; browseFilter="all"; void readBrowser()}
          })
        } catch (cause) {
          browseError = cause instanceof Error ? cause.message : String(cause)
          changed.Fire()
        }
      }
      return view.Memo("task-trajectory:" + props.sessionId, changed.Version() + ":" + props.width, () => {`,
  )
  replace(
    `          I18n,\n        )\n      }),\n  })\n\n  /** @param {TaskSession} scope`,
    `          I18n,\n        )\n      })\n    },\n  })\n\n  /** @param {TaskSession} scope`,
  )
  await writeFile(resolve(target, "task-trajectory.js"), js)
}

/** Return the tiny native/browser bridge embedded in the generated init.js. */
export function register(): string {
  return `  const rpc = async (_scope, method, input) => {
    const responses = require("./trajectory-state").value?.responses
    const value = responses?.[method]
    if(method==="nativeList")return {...value,items:value.items.filter(item=>(input.scope==="project"||item.sessionID===input.sessionID)&&(!input.state||item.status===input.state))}
    if(method==="nativeDetail"&&input.taskID!==value.task.id)throw Error("Only LZ-212 has a recorded trajectory in this demo.")
    if (value !== undefined) return value
    throw new Error("Trajectory demo has no " + method)
  }
  registerTaskTrajectory(ctx, rpc)
`
}
