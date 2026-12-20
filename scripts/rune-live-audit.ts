import { createConnection } from "node:net"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"

/** Native OpenCode window evidence. Run against the actual app's --inspect-socket. */
type NativeTree = {
  frame: number
  revision: number
  idle: boolean
  tree: {
    elements: {
      key?: string
      role?: string
      label?: string
      text?: string
      rect?: number[]
      layerOpacity?: number
      inert?: boolean
    }[]
    warnings?: string[]
    viewport: number[]
  }
}

function inspect<T>(socket: string, method: string, params: object = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    const connection = createConnection(socket)
    let response = ""
    connection.setTimeout(15_000, () => connection.destroy(new Error(`Rune ${method} timed out`)))
    connection.on("error", reject)
    connection.on("connect", () => {
      connection.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n")
    })
    connection.on("data", (data) => {
      response += data.toString()
      const end = response.indexOf("\n")
      if (end < 0) return
      connection.end()
      try {
        const message = JSON.parse(response.slice(0, end))
        if (message.error) reject(new Error(JSON.stringify(message.error)))
        else resolve(message.result)
      } catch (error) {
        reject(error)
      }
    })
  })
}

const [socket, destination, panelKey, ...arguments_] = process.argv.slice(2)
const active = arguments_.includes("--active")
const expected = arguments_.filter((value) => value !== "--active")
if (!socket || !destination || !panelKey)
  throw new Error(
    "Usage: bun scripts/rune-live-audit.ts INSPECT_SOCKET OUTPUT_DIR PANEL_KEY [EXPECTED_VISIBLE_KEY_OR_LABEL ...] [--active]",
  )
await mkdir(destination, { recursive: true })
// The panel transition may still be presenting the previous frame. Start the sample
// only after the initial animation settles; bound the wait for actively updating surfaces.
for (let attempt = 0; attempt < 12; attempt++) {
  const sample = await inspect<NativeTree>(socket, "tree")
  if (sample.idle) break
  await Bun.sleep(250)
}
const samples: NativeTree[] = []
for (let i = 0; i < 4; i++) {
  const sample = await inspect<NativeTree>(socket, "tree")
  if (!sample.tree.elements.some((node) => node.key === panelKey))
    throw new Error(`Expected active native panel ${panelKey}`)
  samples.push(sample)
  if (i < 3) await Bun.sleep(1000)
}
const first = samples[0]!
const last = samples.at(-1)!
const [width = 0, height = 0] = last.tree.viewport
const visible = last.tree.elements.filter(({ rect, layerOpacity, inert }) => {
  if (!rect || inert || layerOpacity === 0) return false
  const [x = 0, y = 0, w = 0, h = 0] = rect
  return w > 0 && h > 0 && x < width && y < height && x + w > 0 && y + h > 0
})
const missing = expected.filter(
  (value) =>
    !visible.some((node) => node.key === value || node.label === value || node.text === value),
)
const renderErrors = visible
  .flatMap(({ text, label }) => [text, label])
  .filter((value): value is string =>
    Boolean(
      value &&
      /stopped drawing|settings failed to render|stopped after a script error/i.test(value),
    ),
  )
const requestedPath = join(destination, "screen.png")
const screenshot = (await Bun.file(requestedPath).exists())
  ? join(destination, `screen-${Date.now()}.png`)
  : requestedPath
const summary = {
  screenshot,
  active,
  panel: panelKey,
  expected,
  missing,
  renderErrors,
  seconds: 3,
  frameDelta: last.frame - first.frame,
  revisionDelta: last.revision - first.revision,
  settled: samples.every((sample) => sample.idle),
  viewport: last.tree.viewport,
  nodeCount: last.tree.elements.length,
  warnings: last.tree.warnings ?? [],
  samples: samples.map(({ frame, revision, idle }) => ({ frame, revision, idle })),
}
await Bun.write(join(destination, "tree.json"), JSON.stringify(last, null, 2))
await Bun.write(join(destination, "audit.json"), JSON.stringify(summary, null, 2))
if (!active && !last.idle)
  throw new Error("The last native frame is still animating; repeat once settled")
await inspect(socket, "snap", { path: screenshot })
console.log(JSON.stringify(summary, null, 2))
if (missing.length || renderErrors.length)
  throw new Error(`Native surface verification failed: ${[...missing, ...renderErrors].join(", ")}`)
