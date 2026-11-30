import { unsentAttemptYields } from "./scheduling-selection.ts"
import type { AttemptRow, RunnerStore } from "./store.ts"

/** Only an admitted prompt for the current input makes a preparer a writer. */
function hasCurrentPrompt(store: RunnerStore, attempt: AttemptRow): boolean {
  return store
    .effects(attempt.plan_id)
    .some(
      (effect) =>
        effect.attempt_id === attempt.id &&
        effect.kind === "prompt" &&
        JSON.parse(effect.payload).messageID === attempt.message_id &&
        effect.state !== "failed",
    )
}

/** Scope amendments and dispatch use the same live rank and admitted-input ownership. */
export function attemptReservationYields(
  store: RunnerStore,
  other: AttemptRow,
  attempt: AttemptRow,
): boolean {
  return (
    other.state === "preparing" &&
    !hasCurrentPrompt(store, other) &&
    unsentAttemptYields(
      {
        attemptID: other.id,
        startedAt: other.started_at,
        priority: JSON.parse(store.plan(other.plan_id)!.body).priority,
      },
      {
        attemptID: attempt.id,
        startedAt: attempt.started_at,
        priority: JSON.parse(store.plan(attempt.plan_id)!.body).priority,
        admitted: attempt.state !== "preparing" || hasCurrentPrompt(store, attempt),
      },
    )
  )
}
