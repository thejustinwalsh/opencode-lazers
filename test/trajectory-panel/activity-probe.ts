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
import type { ChangedEvent, StreamsTransport } from "../../src/streams/gui.ts"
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
const listeners = new Set<(event: ChangedEvent) => void>()
let seq = 0
let attempt = { id: "a1", planID: "p", number: 1, sessionID: "s1" }
let host = { attemptID: "a1", sessionID: "s1", agent: "lazers-implementor" }
let history: (typeof attempt)[] = []
let activityReadFailed = false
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
              plan_id: attempt.planID,
            },
          ]
        : [{ task_id: "t1" }, { task_id: "t2" }]
      : input.source === "trajectory.attempts"
        ? (id === "t1" ? [attempt, ...history] : []).map((entry) => ({
            id: entry.id,
            plan_id: entry.planID,
            number: entry.number,
            state: entry === attempt ? "running" : "failed",
            session_id: entry.sessionID,
            started_at: entry === attempt ? 2 : 1,
            takeover: entry.sessionID.startsWith("lazers-takeover:"),
          }))
        : input.source === "tasks.currentActivity" && id === "t1"
          ? [
              {
                task_id: id,
                node_state: "running",
                attempt_id: host.attemptID,
                attempt_session_id: host.sessionID,
                attempt_workspace: "/work",
                takeover: host.agent === "architect",
                host_agent: host.agent,
                host_attempt_id: host.attemptID,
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
    const input = streams.get(id)!
    if (activityReadFailed && input.source === "tasks.currentActivity")
      throw new Error("activity read failed")
    return frame(input)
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
    listeners.add(fn)
    return () => {
      listeners.delete(fn)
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
const wait = async (label: string, taskID = "t1", activityAttempt?: string) => {
  for (let i = 0; i < 200; i++) {
    const report = model.data().report
    if (
      report?.task.id === taskID &&
      report.activity?.attemptID === activityAttempt &&
      reportTaskView(report).label === label
    )
      return
    await Bun.sleep(5)
  }
  const report = model.data().report
  throw new Error(
    `expected ${taskID}/${activityAttempt}: ${label}, got ${report?.task.id}/${report?.activity?.attemptID}: ${report && reportTaskView(report).label}`,
  )
}
await wait("Running", "t1", "a1")
busy = false
refresh()
await wait("Idle", "t1", "a1")
outcome = "succeeded"
refresh()
await wait("Checks pending", "t1", "a1")
workspace = "/other"
refresh()
await wait("Assigned", "t1", "a1")
workspace = "/work"
busy = true
outcome = null
held = true
refresh()
await wait("Waiting", "t1", "a1")
held = false
attempt = { ...attempt, id: "a2", number: 2, sessionID: "s2" }
refresh()
await wait("Assigned")
host = { ...host, attemptID: "a2" }
refresh()
await wait("Assigned")
host = { ...host, sessionID: "s2" }
refresh()
await wait("Running", "t1", "a2")
activityReadFailed = true
refresh()
await wait("Assigned")
activityReadFailed = false
refresh()
await wait("Running", "t1", "a2")
history = [attempt]
attempt = { id: "b1", planID: "new-plan", number: 1, sessionID: "s3" }
host = { attemptID: "b1", sessionID: "s3", agent: "lazers-implementor" }
refresh()
await wait("Running", "t1", "b1")
attempt = {
  id: "b2",
  planID: "new-plan",
  number: 2,
  sessionID: "lazers-takeover:fixture",
}
host = { attemptID: "b2", sessionID: "ses_current_architect", agent: "architect" }
refresh()
await wait("Running", "t1", "b2")
model.selectTask("t2")
await wait("Assigned", "t2")
dispose()
await Bun.sleep(10)
if (streams.size || listeners.size) throw new Error("streams not disposed")
