#!/usr/bin/env bun
/**
 * Inspect one durable routed completion in Stately Inspector.
 *
 *   bun scripts/xstate-inspect-task.ts --db <tasks.sqlite> --task <task-id>
 *   bun scripts/xstate-inspect-task.ts --db <tasks.sqlite> --task <task-id> --once
 *
 * Start the optional relay first with `bun scripts/xstate-inspector-server.ts`.
 */
import { createWebSocketInspector } from "@statelyai/inspect"
import { taskDatabasePath } from "../src/storage.ts"
import { openTaskInspection } from "../src/runner/xstate-inspection-watch.ts"
import {
  inspectionEnvelope,
  sanitizeInspectionContext,
  sanitizeInspectionEvent,
} from "../src/runner/xstate-inspector.ts"

const argument = (name: string) => {
  const index = Bun.argv.indexOf(name)
  return index === -1 ? undefined : Bun.argv[index + 1]
}
const taskID = argument("--task")
const project = argument("--project")
const databasePath = argument("--db") ?? taskDatabasePath()
const relayURL =
  argument("--relay-url") ?? process.env.LAZERS_STATELY_RELAY ?? process.env.LAZERS_STATALEY_RELAY
const once = Bun.argv.includes("--once")
if (!taskID)
  throw new Error("Usage: bun scripts/xstate-inspect-task.ts --db <tasks.sqlite> --task <task-id>")
const inspection = openTaskInspection(databasePath, taskID, project)
const report = (targets: ReturnType<typeof inspection.readTargets>) =>
  console.log(JSON.stringify({ taskID: inspection.taskID, targets }))
if (once) {
  report(inspection.readTargets())
  inspection.close()
  process.exit(0)
}
if (!relayURL) {
  inspection.close()
  throw new Error(
    "Pass --relay-url with the watcher WebSocket printed by xstate-inspector-server.ts (or set LAZERS_STATELY_RELAY)",
  )
}
const inspector = createWebSocketInspector({
  url: relayURL,
  sanitizeEvent: sanitizeInspectionEvent,
  sanitizeContext: sanitizeInspectionContext,
  serialize: inspectionEnvelope,
})
const stop = () => {
  inspector.stop()
  inspection.close()
  process.exit(0)
}
inspection.watch(inspector, {
  onSnapshot: report,
  onError: (error) => {
    console.error(error)
    stop()
  },
})
process.once("SIGINT", stop)
process.once("SIGTERM", stop)
