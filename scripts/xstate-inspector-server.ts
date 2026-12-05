#!/usr/bin/env bun
import { createInspectorServer } from "@statelyai/inspect/server"

const port = Number(process.env.PORT ?? 8080)
const server = createInspectorServer({ port, autoOpen: false })
console.log(`Stately Inspector relay listening on port ${port}`)
console.log(`Visualiser bridge: ${process.env.PORTLESS_URL ?? `http://localhost:${port}`}`)
console.log(`Stately visualiser: https://stately.ai/inspect`)
console.log(`Watcher WebSocket: ws://localhost:${port}`)
console.log(
  `Watch a task: bun scripts/xstate-inspect-task.ts --relay-url ws://localhost:${port} --task PROJ-20`,
)
if (process.env.PORTLESS_URL)
  console.log(`Secure watcher WebSocket: ${process.env.PORTLESS_URL.replace(/^http/, "ws")}`)
process.once("SIGINT", () => {
  server.stop()
  process.exit(0)
})
process.once("SIGTERM", () => {
  server.stop()
  process.exit(0)
})
await new Promise(() => undefined)
