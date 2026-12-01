import { createRoot } from "solid-js"
import { createTrajectoryModel } from "../../src/trajectory-panel/panel-state.ts"
import { taskScheduleRef, taskCurrentActivityRef } from "../../src/streams/sources/tasks-ref.ts"
import {
  trajectoryAttemptsRef,
  trajectoryEventsRef,
  trajectoryEffortRef,
  trajectoryTranscriptRef,
} from "../../src/trajectory-panel/streams.ts"
import { streamColumns } from "../../src/streams/source.ts"
import { frameSize, writeFrame } from "../../src/streams/frame.ts"
import type { StreamsTransport } from "../../src/streams/gui.ts"
import { reportTaskView } from "../../src/trajectory-panel/attempt-state.ts"

const refs = [
  taskScheduleRef,
  taskCurrentActivityRef,
  trajectoryAttemptsRef,
  trajectoryEventsRef,
  trajectoryEffortRef,
  trajectoryTranscriptRef,
]
type Open = Parameters<StreamsTransport["open"]>[0]
const streams = new Map<string, Open>()
const listeners = new Set<(event: { stream: string; seq: number }) => void>()
let seq = 0
let attempt = "a1"
let busy = true
let outcome: string | null = null
let workspace = "/work"
let held = false
const frame = (input: Open) => {
  const columns = streamColumns(
    refs.find((ref) => ref.name === input.source)! as never,
    input.window,
  )
  const filter = input.filter as { taskID?: string; tasks?: string[] }
  const id = filter.taskID ?? filter.tasks?.[0] ?? "t1"
  const records: Record<string, unknown>[] =
    input.source === "tasks.schedule"
      ? filter.taskID
        ? [
            {
              task_id: id,
              status: "running",
              node_state: "running",
              plan_state: held ? "blocked" : "running",
              plan_id: "p",
            },
          ]
        : [{ task_id: "t1" }, { task_id: "t2" }]
      : input.source === "trajectory.attempts"
        ? [
            {
              id: attempt,
              plan_id: "p",
              number: 1,
              state: "running",
              session_id: "s1",
              started_at: 1,
            },
          ]
        : input.source === "tasks.currentActivity"
          ? [
              {
                task_id: id,
                node_state: "running",
                attempt_id: attempt,
                attempt_session_id: "s1",
                attempt_workspace: "/work",
                host_agent: "lazers-implementor",
                host_attempt_id: attempt,
                host_directory: workspace,
                busy,
                outcome,
              },
            ]
          : []
  const cells = records.map((row) => Object.keys(columns).map((key) => row[key] ?? null))
  const bytes = new Uint8Array(frameSize(columns, cells))
  writeFrame(
    bytes.buffer,
    0,
    columns,
    { revision: ++seq, count: cells.length, before: 0, after: 0 },
    cells,
  )
  return { seq, data: btoa(String.fromCharCode(...bytes)) }
}
const transport: StreamsTransport = {
  async open(input) {
    streams.set(input.stream, input)
    return frame(input)
  },
  async read(id) {
    return frame(streams.get(id)!)
  },
  async slide(id) {
    return frame(streams.get(id)!)
  },
  async seek(id) {
    return frame(streams.get(id)!)
  },
  async close(id) {
    streams.delete(id)
  },
  async touch() {
    return { alive: true }
  },
  onChanged(fn) {
    listeners.add(fn as never)
    return () => {
      listeners.delete(fn as never)
    }
  },
}
const refresh = () => {
  for (const id of streams.keys()) for (const fn of listeners) fn({ stream: id, seq: ++seq })
}
const { model, dispose } = createRoot((dispose) => ({
  dispose,
  model: createTrajectoryModel({
    key: "x",
    transport,
    project: "/project",
    projectID: "p",
    projectDirectory: "/project",
    scope: { kind: "project", sessionID: "owner" },
    preferences: { taskID: "t1", selection: null },
  }),
}))
const wait = async (label: string) => {
  for (let i = 0; i < 200; i++) {
    const report = model.data().report
    if (report && reportTaskView(report).label === label) return
    await Bun.sleep(5)
  }
  throw new Error(
    `expected ${label}, got ${model.data().report && reportTaskView(model.data().report!).label}`,
  )
}
await wait("Running")
busy = false
refresh()
await wait("Idle")
outcome = "succeeded"
refresh()
await wait("Checks pending")
workspace = "/other"
refresh()
await wait("Assigned")
workspace = "/work"
busy = true
outcome = null
held = true
refresh()
await wait("Waiting")
held = false
attempt = "a2"
refresh()
await wait("Running")
model.selectTask("t2")
await wait("Running")
dispose()
await Bun.sleep(10)
if (streams.size || listeners.size) throw new Error("streams not disposed")
