import type { RunnerStore } from "./store.ts"
import { taskHandoff } from "./task-handoff.ts"
import { renderCompactTaskHandoff, renderTaskHandoff } from "./task-handoff-view.ts"

/** Render the current task packet at native delivery, including after a cold dispatch. */
export function taskHandoffBrief(
  store: RunnerStore,
  planID: string,
  taskIDs: readonly string[],
  options?: {
    compact?: boolean
    includedAcceptanceAttempts?: ReadonlySet<string>
    omitReview?: boolean
  },
) {
  return store.read((db) =>
    [...new Set(taskIDs)]
      .map((taskID) => {
        const handoff = taskHandoff(db, {
          projectDirectory: store.repository.projectDirectory,
          planID,
          taskID,
        })
        if (
          handoff?.acceptedResult &&
          options?.includedAcceptanceAttempts?.has(handoff.acceptedResult.attemptID)
        )
          delete handoff.acceptedChecks
        return handoff
          ? options?.compact &&
            !handoff.acceptedResult &&
            !handoff.lastFailure &&
            !handoff.integrationReview &&
            !handoff.binding.completion?.feedback
            ? renderCompactTaskHandoff(handoff)
            : renderTaskHandoff(handoff, { omitReview: options?.omitReview })
          : `Task ${taskID}: read its current contract with lz-get-task.`
      })
      .join("\n\n"),
  )
}
