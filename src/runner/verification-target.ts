import { CodeReviewIntegrationTargetStore } from "../code-review/integrations/target-store.ts"
import { containedTargetHead } from "./integration/target-ref.ts"
import type { AttemptRow } from "./store.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import { gitAsync } from "./artifacts.ts"
import { VerificationReviewBasisError } from "./verification-review-basis-error.ts"
import { sharedReturnBase } from "./runtime-helpers.ts"

/**
 * Isolated verification follows a task's registered integration target, not an unrelated plan-home
 * checkout. Unbound legacy tasks keep their historical home comparison.
 */
export async function verificationReviewHead(
  core: RuntimeCore,
  planID: string,
  attempt: AttemptRow,
): Promise<string | undefined> {
  const { store } = core
  if (store.isPlanHomeWorkspace(planID, attempt.workspace)) return sharedReturnBase(attempt)

  let selected: ReturnType<CodeReviewIntegrationTargetStore["targetForTask"]>
  try {
    selected = new CodeReviewIntegrationTargetStore(store.repository).targetForTask(attempt.task_id)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new VerificationReviewBasisError(
      `Could not load the selected integration target for verification: ${detail}`,
      { cause: error },
    )
  }
  if (!selected) return gitAsync(store.planGitDirectory(planID), ["rev-parse", "HEAD"])

  const { target } = selected
  if (target.projectID !== core.projectID)
    throw new VerificationReviewBasisError(
      "The selected integration target belongs to another OpenCode project",
    )
  if (!target.taskIDs.includes(attempt.task_id))
    throw new VerificationReviewBasisError(
      "The selected integration target does not include this task",
    )

  try {
    return await containedTargetHead(core.directory, target)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new VerificationReviewBasisError(
      `The selected integration target ${target.branch} is unavailable for verification: ${detail}`,
      { cause: error },
    )
  }
}
