import { routedCompletionMachine, type RoutedCompletionState } from "./routed-completion.ts"
import { lifecycleMachines } from "./lifecycle-machines.ts"
import type { StatelyInspectionEvent } from "@statelyai/inspect"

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

export const routedCompletionDefinition = JSON.stringify(routedCompletionMachine.toJSON())
/** The diagrams used by the runtime, rather than a hand-maintained inspector-only copy. */
export const taskPhaseDefinition = JSON.stringify(lifecycleMachines.taskPhase.toJSON())
export const integrationReviewDefinition = JSON.stringify(
  lifecycleMachines.integrationReview.toJSON(),
)

/** The same config Stately receives when an XState actor is inspected directly. */
export function inspectionMachineConfig(kind: "completion" | "integration" | "task-phase") {
  if (kind === "completion") return routedCompletionMachine.config
  if (kind === "integration") return lifecycleMachines.integrationReview.config
  return lifecycleMachines.taskPhase.config
}

/** Durable inspection roots are stable across watcher restarts, including event and snapshot messages. */
export function inspectionEnvelope(event: StatelyInspectionEvent) {
  return { ...event, rootId: event.sessionId }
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
