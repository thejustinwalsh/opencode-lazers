import type { Accessor } from "solid-js"
import type { TaskSpec } from "../task.ts"
import type { TaskScope } from "../streams/sources/tasks-ref.ts"
import type { StreamsTransport } from "../streams/gui.ts"
import type { WindowRead } from "./detail-read.ts"
import type { TaskTransport } from "./panel-state.ts"
import type { TaskStartSource, TaskStartSourceRequired } from "./contract.ts"
import type { TaskStateSelection } from "./state-filter.ts"
import type { ExecutionListRow } from "./task-row.ts"
import type {
  TaskRadarRequest,
  TaskReviewOpener,
  TaskTrajectoryRequest,
  TaskView,
} from "./panel.tsx"

/** A real connection, not a native panel/session impersonation. Absent scope means operator access. */
export type TasksConnection = {
  key: string
  project?: string
  directories?: readonly string[]
  scope?: TaskScope
  streams: StreamsTransport
  read: (signal: AbortSignal) => WindowRead
  start: TaskTransport["start"]
  changes: TaskTransport["changes"]
  online: TaskTransport["online"]
  close(): void
}

export type TasksBinding = {
  visible: Accessor<boolean>
  ready: Accessor<boolean>
  error: Accessor<unknown>
  online: Accessor<boolean>
  /** Stable identity of the selected server/client/scope; changes fence all old reads. */
  key: Accessor<string>
  preferences: {
    value(): TaskView
    update(change: Partial<TaskView>): void
    states(): readonly TaskStateSelection[] | undefined
    setStates(states: readonly TaskStateSelection[]): void
  }
  /** Only native Tasks exposes the session/project switch. */
  sessionScope: boolean
  connect(signal: AbortSignal): TasksConnection
  sourceChoice?: {
    pending(): (TaskStartSourceRequired & { taskID: string }) | undefined
    choose(source: TaskStartSource): void
    cancel(): void
  }
  navigation: {
    session(id: string): void
    source(
      source: NonNullable<ExecutionListRow["sourcePlan"]>,
      task: TaskSpec,
      signal: AbortSignal,
    ): Promise<void>
    trajectory(target: TaskTrajectoryRequest): void
    radar(target: TaskRadarRequest): void
    review?: (target: Parameters<TaskReviewOpener>[1]) => void
  }
}
