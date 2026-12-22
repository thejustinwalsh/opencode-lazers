import { readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

// Keep the shipped declaration cards and graph. Replace the host-only
// actions in this disposable copy so a story never reaches a workspace or RPC.
export async function stage(dest: string) {
  let js = await readFile(resolve(import.meta.dir, "../../desktop/rune/review.js"), "utf8")
  function splice(start: string, end: string, body: string) {
    const a = js.indexOf(start),
      b = js.indexOf(end, a + 1)
    if (a < 0 || b < 0) throw Error("Changes binding changed: " + start)
    js = js.slice(0, a) + body + js.slice(b)
  }
  splice(
    "  function openReview(",
    "  function render(v",
    `
  let previous=""
  `,
  )
  splice(
    "    const toolbar =",
    "    const warning =",
    `    const toolbar = v.row(row,[head(comparison.taskReference),gap(),hint("Sample task")])
`,
  )
  splice(
    "    function fileLink(",
    "    /** @type {any[]} */",
    `
    function fileLink(key,path,startLine,detail=""){
      return hint(path+(startLine?":"+startLine:"")+(detail?" · "+detail:""))
    }
`,
  )
  splice(
    "      afterPath ? button",
    "  ctx.AddPanel({",
    `    ])
  }
`,
  )
  splice(
    "    render: (view, props) =>",
    "  ctx.AddCommand",
    `
    render: (view,props)=>{
      if(props.demo && props.demo!==previous){
        previous=props.demo
        const frame=JSON.parse(previous)
        target={id:props.sessionId}
        comparison=frame.comparison
        files=frame.files
        impact=frame.impact
        expanded.clear()
        if(frame.expand) expanded.add(frame.expand)
      }
      changed.Version()
      return render(ui,props.width)
    }
  })
`,
  )
  js = js.replace("  return openReview", "")
  await writeFile(resolve(dest, "review.js"), js)
}
export function register() {
  return 'require("./review").registerReview(ctx)'
}
