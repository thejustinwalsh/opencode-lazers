import type { AttemptRow, RunnerStore } from "./store.ts"

/** Missing input metadata belongs only to an attempt's original execution, never a continuation. */
export function legacyVerificationInputAllowed(store: RunnerStore, attempt: AttemptRow) {
  const filter = { payload: { attemptID: attempt.id } }
  return (
    !store.hasActivity(attempt.plan_id, attempt.task_id, {
      ...filter,
      events: ["ATTEMPT_RESUMED"],
    }) &&
    store.activityCount(attempt.plan_id, attempt.task_id, {
      ...filter,
      events: ["TAKEOVER_SUBMITTED"],
    }) <= 1
  )
}

export function verificationInputMatches(
  recorded: { messageID?: unknown },
  messageID: string,
  legacyAllowed: boolean,
) {
  return recorded.messageID === undefined ? legacyAllowed : recorded.messageID === messageID
}
