import {
  integrationReviewActions,
  type IntegrationReviewRecord,
} from "./integration-review/contract.ts"
import { boundReviewDecisionIn } from "./integration-review/store.ts"
import type { OutboxRow, RunnerStore } from "./store.ts"

export function isReviewDecisionRow(row: OutboxRow) {
  return JSON.parse(row.payload).status === "integration-review"
}

export function boundReviewDecision(store: RunnerStore, row: OutboxRow, sessionID: string) {
  const { status, reviewID, round, state } = JSON.parse(row.payload)
  if (
    status !== "integration-review" ||
    typeof reviewID !== "string" ||
    !Number.isInteger(round) ||
    (state !== "reported" && state !== "stopped")
  )
    return undefined
  return store.read((db) =>
    boundReviewDecisionIn(
      db,
      store.repository.projectDirectory,
      { reviewID, planID: row.plan_id, round, state },
      sessionID,
    ),
  )
}

/** A review notice grants no access to the journal's generic plan/acceptance envelope. */
export function reviewDecisionNotice(row: OutboxRow, review: IntegrationReviewRecord): OutboxRow {
  return {
    ...row,
    payload: JSON.stringify({
      planID: review.planID,
      version: row.version,
      status: "integration-review",
      reviewID: review.id,
      round: review.round,
      state: review.state,
      taskIDs: review.taskIDs,
      ...(review.taskID ? { taskID: review.taskID } : {}),
      finalCommit: review.finalCommit,
      reason: review.detail,
      problems: review.problems,
      allowedActions: integrationReviewActions(review.state),
    }),
  }
}

export function reviewDecisionBrief(review: IntegrationReviewRecord) {
  return [
    `Review ${review.id} · round ${review.round} · ${review.state}`,
    review.report && `Auditor report:\n${JSON.stringify(review.report)}`,
    review.completion?.packet &&
      `Auditor self-evaluation:\n${JSON.stringify(review.completion.packet)}`,
  ]
    .filter(Boolean)
    .join("\n")
}
