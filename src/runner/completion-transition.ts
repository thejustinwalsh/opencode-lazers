import type { RunnerStore } from "./store.ts"
import type { RoutedCompletionEvent, RoutedCompletionState } from "./routed-completion.ts"

export const ROUTED_COMPLETION_TRANSITION = "ROUTED_COMPLETION_TRANSITION"

export const completionActorID = (attemptID: string, inputID: string) =>
  `completion:${attemptID}:${inputID}`
export const legacyCompletionActorID = (attemptID: string, inputID: string) =>
  `legacy-completion:${attemptID}:${inputID}`
export const taskPhaseActorID = (taskID: string) => `task-phase:${taskID}`
export const integrationActorID = (reviewID: string) => `integration:${reviewID}`
export const integrationCompletionActorID = (reviewID: string, round: number) =>
  `integration-completion:${reviewID}:${round}`

export type CompletionTransitionState = {
  routeState: RoutedCompletionState
  failureCount: number
  failureLimit: number
}

/**
 * Write the public, non-authored part of one routed completion transition.
 *
 * The helper deliberately stores one transition row per task ID because the history table's
 * task_id column is the durable cursor/filter used by inspectors and recovery. The complete task
 * set remains in the envelope so a plan-scoped route is still understandable without packets,
 * prompts or check output. Callers may invoke this inside an existing `store.atomic` block;
 * RunnerStore's nested transaction is a savepoint on the same connection.
 */
export function recordCompletionTransition(
  store: RunnerStore,
  planID: string,
  taskIDs: readonly string[],
  actorID: string,
  eventType: RoutedCompletionEvent["type"],
  state: CompletionTransitionState,
): number {
  const uniqueTaskIDs = [...new Set(taskIDs)]
  if (uniqueTaskIDs.length === 0) throw new Error("A routed completion transition needs a task ID")
  if (!Number.isSafeInteger(state.failureCount) || state.failureCount < 0)
    throw new Error("Routed completion failure count must be a non-negative integer")
  if (!Number.isSafeInteger(state.failureLimit) || state.failureLimit < 1)
    throw new Error("Routed completion failure limit must be a positive integer")

  const payload = {
    actorID,
    eventType,
    taskIDs: uniqueTaskIDs,
    routeState: state.routeState,
    failureCount: state.failureCount,
    failureLimit: state.failureLimit,
  }
  for (const taskID of uniqueTaskIDs)
    store.record(planID, taskID, ROUTED_COMPLETION_TRANSITION, payload)
  return uniqueTaskIDs.length
}
