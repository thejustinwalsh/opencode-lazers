// Isolated process: the browser build of Solid replaces "solid-js" here, never in other tests.
import { mock } from "bun:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { frameSize, writeFrame, type Columns } from "../streams/frame.ts"
import type { StreamsTransport } from "../streams/gui.ts"
import { liveHistoryRef } from "../streams/sources/live-history-ref.ts"
import { radarFlowRefs } from "../streams/sources/radar-flow-ref.ts"
import { radarRefs } from "../streams/sources/radar-ref.ts"
import { quietSentences } from "./flow-model.ts"

const until = async (condition: () => boolean) => {
  for (let i = 0; i < 400 && !condition(); i++) await new Promise((r) => setTimeout(r, 5))
  assert.ok(condition())
}

/** One frame of `rows` (objects by column name) as the Streams RPC sends it. */
function frame(columns: Columns, rows: Record<string, unknown>[]) {
  const cells = rows.map((row) => Object.keys(columns).map((name) => row[name] ?? null))
  const buffer = new ArrayBuffer(frameSize(columns, cells))
  writeFrame(buffer, 0, columns, { revision: 1, count: rows.length, before: 0, after: 0 }, cells)
  return { seq: 1, data: Buffer.from(buffer).toString("base64") }
}

const COLUMNS: Record<string, Columns> = {
  [radarRefs.sessions.name]: radarRefs.sessions.columns,
  [radarRefs.assignments.name]: radarRefs.assignments.columns,
  [radarRefs.scheduler.name]: radarRefs.scheduler.columns,
  [radarRefs.workload.name]: radarRefs.workload.columns,
  [radarRefs.nativeCalls.name]: radarRefs.nativeCalls.columns,
  [radarFlowRefs.steps.name]: radarFlowRefs.steps.columns,
  [radarFlowRefs.transcripts.name]: radarFlowRefs.transcripts.columns,
  [liveHistoryRef.name]: liveHistoryRef.columns,
}

// A running worker whose session row arrives after its assignment is one row.
const now = Date.now()
const worker = {
  id: 3,
  session_id: "ses-worker",
  role: "worker",
  title: "LZ · worker",
  attempt_id: "attempt-1",
  task_id: "task-1",
  busy: true,
  pending_input: false,
  pending_permissions: 0,
  pending_forms: 0,
  archived: false,
  created_at: now - 1000,
  updated_at: now,
  host_updated_at: now,
}
const assignment = {
  id: "attempt-1",
  session_id: "ses-worker",
  plan_id: "plan-1",
  task_id: "task-1",
  number: 1,
  state: "running",
  started_at: now - 1000,
  tool_count: 0,
  takeover: false,
  reference: "LZ-1",
  title: "worker",
}
const missingAssignment = {
  ...assignment,
  id: "attempt-missing",
  session_id: "ses-missing",
}

function rowsFor(source: string, sessionID?: string) {
  if (source === radarRefs.sessions.name) return sessionID === "ses-missing" ? [] : [worker]
  if (source === radarRefs.assignments.name) return [assignment, missingAssignment]
  return []
}

// The project's session window answers after the assignments: the worker is outside it at first.
let release!: () => void
const windowGate = new Promise<void>((resolve) => (release = resolve))
const transport: StreamsTransport = {
  async open(input) {
    const columns = COLUMNS[input.source]!
    const filter = input.filter as { sessionID?: string }
    if (input.source === radarRefs.sessions.name) {
      if (filter.sessionID === undefined) await windowGate
    }
    return frame(columns, rowsFor(input.source, filter.sessionID))
  },
  slide: async () => frame({ id: "int" }, []),
  seek: async () => frame({ id: "int" }, []),
  read: async () => frame({ id: "int" }, []),
  touch: async () => ({ alive: true }),
  close: async () => {},
  onChanged: () => () => {},
}
// The GUI client is reactive: load the browser build of Solid (the server build never runs effects).
const browser: typeof import("solid-js") = await import(
  createRequire(import.meta.url).resolve("solid-js/dist/solid.js")
)
mock.module("solid-js", () => browser)
{
  const { openMonitorStreams } = await import("./monitor-streams.ts")
  const monitor = openMonitorStreams({
    key: "k",
    transport,
    projectDirectory: "/project",
    scope: { kind: "project", sessionID: "ses-architect" },
    includeUnmanagedSessions: false,
    online: () => true,
  })
  // The worker's own session stream answers first; then the window brings the same row.
  await new Promise((r) => setTimeout(r, 30))
  release()
  await until(() => (monitor.data().live?.sessions.length ?? 0) > 0)
  await new Promise((r) => setTimeout(r, 30))
  const sessions = monitor.data().live!.sessions
  assert.deepEqual(
    sessions.map((session) => session.sessionID),
    ["ses-worker"],
  )
  assert.equal(monitor.data().live!.activityCoverage?.missingSessions, 1)
  assert.match(quietSentences(monitor.data().live!).line, /Recent work may be missing/)
  monitor.dispose()
}
console.log("one worker row")
