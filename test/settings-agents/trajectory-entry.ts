import { createRoot } from "solid-js"
import { createTrajectoryModel } from "../../src/trajectory-panel/panel-state.ts"
import { taskScheduleRef } from "../../src/streams/sources/tasks-ref.ts"
import {
  trajectoryAttemptsRef,
  trajectoryEffortRef,
  trajectoryEventsRef,
  trajectoryTranscriptRef,
} from "../../src/trajectory-panel/streams.ts"
import { streamColumns } from "../../src/streams/source.ts"
import { frameSize, writeFrame, type Columns } from "../../src/streams/frame.ts"
import type { StreamsTransport } from "../../src/streams/gui.ts"

export function mountTrajectory(
  attemptID?: string,
  targetProjectID = "project",
  live?: { transport: StreamsTransport; projectDirectory: string },
) {
  const refs = [
    taskScheduleRef,
    trajectoryAttemptsRef,
    trajectoryEffortRef,
    trajectoryEventsRef,
    trajectoryTranscriptRef,
  ]
  let seq = 0
  const streams = new Map<string, { source: string; window: number }>()
  const frame = (source: string, window: number) => {
    const ref = refs.find((item) => item.name === source)!
    const columns: Columns = streamColumns(ref as never, window)
    const records =
      source === "trajectory.attempts"
        ? [
            {
              id: "real-attempt",
              task_id: "real-task",
              plan_id: "plan",
              number: 1,
              state: "accepted",
              started_at: 10,
              session_id: "worker",
            },
          ]
        : []
    const cells = records.map((row) =>
      Object.keys(columns).map((key) => (row as Record<string, unknown>)[key] ?? null),
    )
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
  const transport = {
    open: async (input: { stream: string; source: string; window: number }) => {
      streams.set(input.stream, input)
      return frame(input.source, input.window)
    },
    read: async (stream: string) => {
      const item = streams.get(stream)!
      return frame(item.source, item.window)
    },
    slide: async (stream: string) => {
      const item = streams.get(stream)!
      return frame(item.source, item.window)
    },
    seek: async (stream: string) => {
      const item = streams.get(stream)!
      return frame(item.source, item.window)
    },
    close: async () => {},
    touch: async () => ({ alive: true }),
    onChanged: () => () => {},
  }
  return createRoot((dispose) => {
    const model = createTrajectoryModel({
      key: "test",
      project: live?.projectDirectory ?? "/project",
      projectID: "project",
      projectDirectory: live?.projectDirectory ?? "/project",
      scope: { kind: "project", sessionID: "s" },
      transport: live?.transport ?? transport,
      preferences: {
        taskID: null,
        selection: null,
        target: attemptID
          ? {
              requestID: "request",
              taskID: "real-task",
              reference: "real-task",
              projectID: targetProjectID,
              projectDirectory: "/project",
              attemptID,
            }
          : null,
      },
    })
    return { model, dispose }
  })
}
