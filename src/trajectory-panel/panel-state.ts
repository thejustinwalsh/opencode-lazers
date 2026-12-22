import { checkKey, detailedChecks } from "./projection.ts"

import type {
  RecordedAttempt,
  RecordedCheck,
  TaskChoice,
  TrajectoryAttempt,
  TrajectoryEvent,
  TrajectoryReport,
} from "./projection.ts"
export type Selection =
  { kind: "attempt"; id: string } | { kind: "check"; id: string } | { kind: "event"; id: string }

export type PanelPreferences = {
  taskID: string | null
  selection: Selection | null
  target?: TaskTrajectoryTarget | null
}

export type TaskTrajectoryTarget = {
  requestID: string
  taskID: string
  reference: string
  projectID: string
  projectDirectory: string
  attemptID?: string
}

export type PanelData = {
  key: string
  tasks: TaskChoice[]
  taskID: string | null
  taskReference: string | null
  report?: TrajectoryReport
  /** The attempts and checks as the timeline plots them. */
  recorded: { attempts: RecordedAttempt[]; checks: RecordedCheck[] }
  selection: Selection | null
  /** The events of the loaded windows (timeline and the selected attempt's transcript), by time. */
  events: TrajectoryEvent[]
  selectionEventSnapshot?: TrajectoryEvent
  /** Every event of the task, loaded or not (the timeline source's exact count). */
  totalEvents: number
  /** The windows do not hold every event: earlier or later rows are read as the view moves. */
  partial: boolean
  /** The selected attempt's message text has not arrived yet. */
  loadingTranscript: boolean
  /** Every stored track is loaded/current; native per-session idle proof is still required. */
  idleCoverageReady?: boolean
  loading: boolean
  stale: boolean
  error: string
  /** Epoch ms of the last frame applied. */
  asOf: number | null
}

export function selectedAttemptFor(data: PanelData | undefined) {
  const report = data?.report
  if (!data || !report) return undefined
  const selection = data.selection
  if (!selection) return report.attempts.at(-1)
  const id =
    selection.kind === "attempt"
      ? selection.id
      : selection.kind === "check"
        ? detailedChecks(report).find((check) => checkKey(check) === selection.id)?.attemptID
        : selectedEventFor(data)?.attemptID
  return id ? report.attempts.find((attempt) => attempt.id === id) : undefined
}

export function selectedEventFor(data: PanelData | undefined) {
  const selection = data?.selection
  if (!data || selection?.kind !== "event") return undefined
  return (
    data.events.find((event) => event.id === selection.id) ??
    (data.selectionEventSnapshot?.id === selection.id ? data.selectionEventSnapshot : undefined)
  )
}
