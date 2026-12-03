import type { SnapshotFrom } from "xstate"
import {
  routedCompletionMachine,
  type RoutedCompletionRow,
  type RoutedCompletionState,
} from "./routed-completion.ts"
import { lifecycleMachines } from "./lifecycle-machines.ts"

export {
  completionActorID,
  integrationActorID,
  integrationCompletionActorID,
  legacyCompletionActorID,
  taskPhaseActorID,
} from "./completion-transition.ts"

/** Data safe to send to a local Stately Inspector. Never include authored packets or diagnostics. */
export type CompletionInspection = {
  taskID: string
  attemptID: string
  sessionID: string
  inputID: string
  routeState: RoutedCompletionState
  failureCount: number
  failureLimit: number
}

export function inspectionSnapshot(row: CompletionInspection): CompletionInspection & {
  machine: "lazers-routed-completion"
} {
  return { machine: "lazers-routed-completion", ...row }
}

/** Remove packets and result text before forwarding an event to Stately or a terminal. */
export function sanitizeInspectionEvent(event: unknown) {
  if (!event || typeof event !== "object") return { type: "unknown" }
  const type = Reflect.get(event, "type")
  return { type: typeof type === "string" ? type : "unknown" }
}

export function sanitizeInspectionContext(context: unknown) {
  if (!context || typeof context !== "object") return {}
  const failures = Reflect.get(context, "failures")
  const failureLimit = Reflect.get(context, "failureLimit")
  return {
    failures: typeof failures === "number" ? failures : 0,
    failureLimit: typeof failureLimit === "number" ? failureLimit : 5,
  }
}

export type CompletionSnapshot = SnapshotFrom<typeof routedCompletionMachine>

export const routedCompletionDefinition = JSON.stringify(routedCompletionMachine.toJSON())
/** The diagrams used by the runtime, rather than a hand-maintained inspector-only copy. */
export const taskPhaseDefinition = JSON.stringify(lifecycleMachines.taskPhase.toJSON())
export const integrationReviewDefinition = JSON.stringify(
  lifecycleMachines.integrationReview.toJSON(),
)

export function completionSnapshot(row: RoutedCompletionRow): CompletionSnapshot {
  return routedCompletionMachine.resolveState({
    value: row.route_state,
    context: { failures: row.failure_count, failureLimit: row.failure_limit },
  })
}

export function inspectionContext(row: CompletionInspection) {
  return {
    taskID: row.taskID,
    attemptID: row.attemptID,
    sessionID: row.sessionID,
    inputID: row.inputID,
    failures: row.failureCount,
    failureLimit: row.failureLimit,
  }
}
