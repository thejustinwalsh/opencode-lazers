import assert from "node:assert/strict"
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
type Frame = Awaited<ReturnType<StreamsTransport["open"]>>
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
const secondAttempt = { id: "c1", planID: "p", number: 1, sessionID: "s-t2" }
const secondHost = {
  attemptID: secondAttempt.id,
  sessionID: secondAttempt.sessionID,
  agent: "lazers-implementor",
}
const taskOf = (input: Open) => {
  const filter = input.filter as { taskID?: string; tasks?: string[] }
  return filter.taskID ?? filter.tasks?.[0]
}

function rowsFor(input: Open): Record<string, unknown>[] {
  const taskID = taskOf(input)
  const current = taskID === "t2" ? secondAttempt : attempt
  switch (input.source) {
    case "tasks.schedule":
      if (!taskID) return [{ task_id: "t1" }, { task_id: "t2" }]
      return [
        {
          task_id: taskID,
          status: "running",
          node_state: "running",
          plan_state: taskID === "t1" && held ? "blocked" : "running",
          plan_id: current.planID,
        },
      ]
    case "trajectory.attempts":
      return [current, ...(taskID === "t1" ? history : [])]
        .toSorted((a, b) => a.number - b.number || a.id.localeCompare(b.id))
        .map((entry) => ({
          id: entry.id,
          plan_id: entry.planID,
          number: entry.number,
          state: entry === current ? "running" : "failed",
          session_id: entry.sessionID,
          started_at: entry === current ? 2 : 1,
          takeover: entry.sessionID.startsWith("lazers-takeover:"),
        }))
    case "tasks.currentActivity": {
      const actor = taskID === "t2" ? secondHost : host
      return [
        {
          task_id: taskID,
          node_state: "running",
          attempt_id: actor.attemptID,
          attempt_session_id: actor.sessionID,
          attempt_workspace: "/work",
          takeover: actor.agent === "architect",
          host_agent: actor.agent,
          host_attempt_id: actor.attemptID,
          host_directory: taskID === "t2" ? "/work" : workspace,
          busy: taskID === "t2" ? false : busy,
          outcome: taskID === "t2" ? "succeeded" : outcome,
        },
      ]
    }
    default:
      return []
  }
}

const frame = (input: Open) => {
  const columns = streamColumns(
    refs.find((ref) => ref.name === input.source)! as never,
    input.window,
  )
  const cells = rowsFor(input).map((row) => Object.keys(columns).map((key) => row[key] ?? null))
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

// The fake transport and Solid projection use only promises after a frame is delivered.
// Drain that turn before inspecting the report, not the transient activity reset.
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
type Method = "open" | "read"
const barriers = new Map<string, (snapshot: Frame) => Promise<Frame>>()
function deferActivity(method: Method, taskID: string) {
  const key = `${method}:${taskID}`
  assert(!barriers.has(key))
  let captured: Frame | undefined
  const release = Promise.withResolvers<void>()
  barriers.set(key, async (snapshot) => {
    captured = snapshot
    await release.promise
    return snapshot
  })
  return {
    assertCaptured() {
      assert(captured, `no frame captured for ${key}`)
    },
    async deliver() {
      assert(captured, `no frame to deliver for ${key}`)
      release.resolve()
      await settle()
    },
  }
}

function response(method: Method, input: Open) {
  // Take the sequence and encode the snapshot before blocking delivery.
  const snapshot = frame(input)
  if (input.source !== "tasks.currentActivity") return snapshot
  const key = `${method}:${taskOf(input)}`
  const barrier = barriers.get(key)
  barriers.delete(key)
  return barrier ? barrier(snapshot) : snapshot
}

const transport: StreamsTransport = {
  async open(input) {
    streams.set(input.stream, input)
    return response("open", input)
  },
  async read(id) {
    const input = streams.get(id)!
    if (activityReadFailed && input.source === "tasks.currentActivity")
      throw new Error("activity read failed")
    return response("read", input)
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
const refresh = async () => {
  for (const id of streams.keys()) {
    const event = { stream: id, seq: ++seq }
    for (const fn of listeners) fn(event)
  }
  await settle()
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
function check(label: string, taskID: string, attemptID: string, sessionID?: string) {
  const report = model.data().report
  assert(report)
  assert.equal(report.task.id, taskID)
  assert(
    report.attempts.some((entry) => entry.id === attemptID),
    `missing attempt ${attemptID}`,
  )
  assert.equal(reportTaskView(report).label, label)
  if (sessionID === undefined) assert.equal(report.activity, undefined)
  else {
    assert.equal(report.activity?.taskID, taskID)
    assert.equal(report.activity?.attemptID, attemptID)
    assert.equal(report.activity?.workerSessionID, sessionID)
  }
}
await settle()
check("Running", "t1", "a1", "s1")
busy = false
await refresh()
check("Idle", "t1", "a1", "s1")
outcome = "succeeded"
await refresh()
check("Checks pending", "t1", "a1", "s1")
workspace = "/other"
await refresh()
check("Assigned", "t1", "a1", "s1")
workspace = "/work"
busy = true
outcome = null
held = true
await refresh()
check("Waiting", "t1", "a1", "s1")

// Keep the session equal to isolate the attempt check, then keep the attempt equal
// to isolate the session check. All frames have finished projecting at each assertion.
held = false
attempt = { ...attempt, id: "a2", number: 2 }
const staleAttempt = deferActivity("read", "t1")
await refresh()
await staleAttempt.deliver()
check("Assigned", "t1", "a2")
host = { ...host, attemptID: "a2" }
await refresh()
check("Running", "t1", "a2", "s1")
host = { ...host, sessionID: "s2" }
await refresh()
check("Assigned", "t1", "a2")
attempt = { ...attempt, sessionID: "s2" }
await refresh()
check("Running", "t1", "a2", "s2")
activityReadFailed = true
await refresh()
check("Assigned", "t1", "a2")
activityReadFailed = false
await refresh()
check("Running", "t1", "a2", "s2")
history = [attempt]
attempt = { id: "b1", planID: "new-plan", number: 1, sessionID: "s3" }
host = { attemptID: "b1", sessionID: "s3", agent: "lazers-implementor" }
await refresh()
check("Running", "t1", "b1", "s3")
attempt = {
  id: "b2",
  planID: "new-plan",
  number: 2,
  sessionID: "lazers-takeover:fixture",
}
host = { attemptID: "b2", sessionID: "ses_owner1", agent: "architect" }
await refresh()
check("Running", "t1", "b2", "ses_owner1")

const oldOwner = deferActivity("read", "t1")
await refresh()
oldOwner.assertCaptured()
host = { ...host, sessionID: "ses_owner2" }
busy = false
await refresh()
check("Idle", "t1", "b2", "ses_owner2")
await oldOwner.deliver()
check("Idle", "t1", "b2", "ses_owner2")

busy = true
const oldTask = deferActivity("read", "t1")
await refresh()
oldTask.assertCaptured()
check("Idle", "t1", "b2", "ses_owner2")
const newTask = deferActivity("open", "t2")
model.selectTask("t2")
await settle()
newTask.assertCaptured()
check("Assigned", "t2", "c1")
await oldTask.deliver()
check("Assigned", "t2", "c1")
await newTask.deliver()
check("Checks pending", "t2", "c1", "s-t2")
dispose()
await settle()
if (streams.size || listeners.size) throw new Error("streams not disposed")
