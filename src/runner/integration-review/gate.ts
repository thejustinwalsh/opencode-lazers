import type { Database } from "bun:sqlite"
import type { CommandInput } from "../schema.ts"
import type { PlanRow } from "../store.ts"
import { PlanInput } from "../schema.ts"
import {
  integrationReviewIdentityIn,
  integrationReviewIn,
  integrationReviewUpdateIn,
} from "./store.ts"
import type { IntegrationReviewRecord } from "./contract.ts"

export type AcceptedIntegrationReview = Pick<
  IntegrationReviewRecord,
  "id" | "finalCommit" | "reviewedHead" | "acceptedTargetHead" | "report"
>

function taskIDsForIntegration(
  plan: PlanRow,
  command: CommandInput,
  batchTaskIDs: readonly string[] | undefined,
) {
  if (command.taskID)
    return {
      scope: "task" as const,
      taskID: command.taskID,
      taskIDs: [...(batchTaskIDs ?? [command.taskID])].toSorted(),
    }
  const planInput = PlanInput.parse(JSON.parse(plan.body))
  return {
    scope: "plan" as const,
    taskID: null,
    taskIDs: planInput.nodes.map(({ taskID }) => taskID).toSorted(),
  }
}

/** Require an accepted review that is bound to the exact source, participants and target head. */
export function requireIntegrationReviewIn(
  db: Database,
  input: {
    projectDirectory: string
    plan: PlanRow
    command: CommandInput
    targetID: string | null
    targetHead: string
    batchTaskIDs?: readonly string[]
  },
): AcceptedIntegrationReview {
  const { command, plan } = input
  const { scope, taskID, taskIDs } = taskIDsForIntegration(plan, command, input.batchTaskIDs)
  const artifact = command.taskID ? command.artifact : plan.artifact
  if (!artifact)
    throw new Error(
      "The accepted candidate has no artifact; stage review after task/plan acceptance",
    )
  const review = integrationReviewIdentityIn(db, {
    projectDirectory: input.projectDirectory,
    planID: plan.id,
    scope,
    taskID,
    artifact,
    targetID: input.targetID,
    targetBranch: command.targetBranch!,
    targetHead: input.targetHead,
    taskIDs,
  })
  if (!review)
    throw new Error(
      `No complete accepted Auditor review matches this exact ${scope}-scoped candidate, participant set, target identity and head. Use the registered lz-integration-review control to stage, review, repair and finalize it before recording integration.`,
    )
  if (
    !review.finalCommit ||
    review.finalCommit !== review.report?.finalCommit ||
    review.acceptedTargetHead !== input.targetHead
  )
    throw new Error(
      "Accepted Auditor review no longer proves its final candidate on this target head",
    )
  return {
    id: review.id,
    finalCommit: review.finalCommit,
    reviewedHead: review.reviewedHead,
    acceptedTargetHead: review.acceptedTargetHead,
    report: review.report,
  }
}

/** The integration receipt and review landing are one database transaction. */
export function markIntegrationReviewLandedIn(
  db: Database,
  input: {
    projectDirectory: string
    reviewID: string
    actor: string
    now: number
  },
) {
  const current = integrationReviewIn(db, input.projectDirectory, input.reviewID)
  if (!current) throw new Error("Accepted integration review disappeared before landing")
  if (current.state === "landed") return current
  if (current.state !== "accepted")
    throw new Error(`Cannot land an integration review in state ${current.state}`)
  return integrationReviewUpdateIn(db, {
    ...input,
    event: "integration-recorded",
    patch: { state: "landed" },
    payload: {
      finalCommit: current.finalCommit,
      acceptedTargetHead: current.acceptedTargetHead,
    },
  })
}
