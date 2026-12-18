import { createConnection } from "node:net"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"

/** Native OpenCode window evidence. Run against the actual app's --inspect-socket. */
type NativeTree = {
  frame: number
  revision: number
  idle: boolean
  tree: {
    elements: { key?: string; role?: string; label?: string; rect?: number[] }[]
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

const [socket, destination, panelKey] = process.argv.slice(2)
if (!socket || !destination || !panelKey)
  throw new Error("Usage: bun scripts/rune-live-audit.ts INSPECT_SOCKET OUTPUT_DIR PANEL_KEY")
await mkdir(destination, { recursive: true })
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
const summary = {
  panel: panelKey,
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
if (!last.idle) throw new Error("The last native frame is still animating; repeat once settled")
await inspect(socket, "snap", { path: join(destination, "screen.png") })
console.log(JSON.stringify(summary, null, 2))
