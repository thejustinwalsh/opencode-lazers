import type { IntegrationReviewInput } from "../../src/runner/integration-review/contract.ts"
import { prepareIntegrationReview } from "../../src/runner/integration-review/stage.ts"
import { reviseReview, stageReview } from "../../src/runner/integration-review/store.ts"
import type { RunnerStore } from "../../src/runner/store.ts"

/** A completed review of a plan's candidate, for a test whose host runs no Auditor. */
export async function recordCompletedReview(
  store: RunnerStore,
  input: Pick<
    Extract<IntegrationReviewInput, { action: "stage" }>,
    "planID" | "taskID" | "artifact" | "candidate" | "targetBranch"
  > & { projectID?: string },
) {
  const { projectID = "project", ...candidate } = input
  const staged: Extract<IntegrationReviewInput, { action: "stage" }> = {
    requestID: "recorded-review",
    action: "stage",
    reason: "Review the accepted candidate.",
    ...candidate,
  }
  const prepared = await prepareIntegrationReview(store, projectID, staged)
  const { review } = stageReview(store, { ...prepared, architectSessionID: "owner" }, Date.now())
  const revise = (event: string, patch: ReturnType<Parameters<typeof reviseReview>[3]>) =>
    reviseReview(store, review.id, { actor: "owner", event, now: Date.now() }, () => patch)!
  revise("started", { state: "running", round: 1 })
  return revise("reported", {
    state: "reported",
    finalCommit: review.candidateHead,
    report: {
      findings: [],
      fixes: [],
      coverage: { selected: review.checks.map(({ id }) => id), omitted: [], uncertain: [] },
      checks: review.checks.map(({ id }) => ({ id, exitCode: 0, evidence: "Passed" })),
      finalCommit: review.candidateHead,
      concerns: [],
    },
  })
}
