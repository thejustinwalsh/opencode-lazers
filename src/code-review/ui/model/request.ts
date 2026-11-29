import type { CodeReviewHistory } from "../../contract.ts"
import type { ReviewRequest } from "./anchor.ts"
import type { ResolveRequest, ReviewTask } from "../transport.ts"

export type Revision = CodeReviewHistory["revisions"][number]

export function selectedResolveRequest(input: {
  taskID?: string
  request: ReviewRequest
  task: Pick<ReviewTask, "planID"> | undefined
  revisions: readonly Revision[]
  latestRetainedAttemptID?: string | null
  latestComparisonLoading: boolean
}): ResolveRequest | null | undefined {
  const { taskID, request, task, revisions, latestRetainedAttemptID, latestComparisonLoading } =
    input
  if (!taskID) return undefined
  const defaultRequestPending =
    (request.mode === "attempt" && !request.attemptID) ||
    (request.mode === "since" && !request.headAttemptID && !request.headComparisonID)
  if (defaultRequestPending && latestComparisonLoading) return undefined
  if (request.mode === "plan" && !task && !request.planID) return undefined
  return resolveRequest(taskID, request, task, revisions, latestRetainedAttemptID) ?? null
}

/** The resolve input for the chosen view, filled from the task's history where the reader left it open. */
export function resolveRequest(
  taskID: string,
  request: ReviewRequest,
  task: Pick<ReviewTask, "planID"> | undefined,
  revisions: readonly Revision[],
  latestRetainedAttemptID?: string | null,
): ResolveRequest | undefined {
  if (request.comparisonID)
    return { taskID, mode: request.mode, comparisonID: request.comparisonID }
  const artifacts = revisions.filter((revision) => revision.artifactRevision)
  const defaultAttemptID =
    latestRetainedAttemptID === undefined
      ? artifacts.at(-1)?.attemptID
      : (latestRetainedAttemptID ?? undefined)
  switch (request.mode) {
    case "task":
      return { taskID, mode: "task" }
    case "live":
      return {
        taskID,
        mode: "live",
        ...(request.attemptID ? { attemptID: request.attemptID } : {}),
      }
    case "plan": {
      const planID = request.planID ?? task?.planID ?? undefined
      return planID ? { taskID, mode: "plan", planID } : undefined
    }
    case "attempt": {
      const attemptID = request.attemptID ?? defaultAttemptID
      return attemptID ? { taskID, mode: "attempt", attemptID } : undefined
    }
    case "since":
      return sinceRequest(taskID, request, defaultAttemptID)
  }
}

function sinceRequest(
  taskID: string,
  request: ReviewRequest,
  defaultAttemptID?: string,
): ResolveRequest | undefined {
  if (request.baseComparisonID && request.headComparisonID)
    return {
      taskID,
      mode: "since",
      baseComparisonID: request.baseComparisonID,
      headComparisonID: request.headComparisonID,
    }
  const headAttemptID = request.headAttemptID ?? defaultAttemptID
  if (!headAttemptID) return undefined
  if (request.baseComparisonID)
    return {
      taskID,
      mode: "since",
      baseComparisonID: request.baseComparisonID,
      headAttemptID,
    }
  const baseAttemptID = request.baseAttemptID
  return baseAttemptID && baseAttemptID !== headAttemptID
    ? { taskID, mode: "since", baseAttemptID, headAttemptID }
    : undefined
}
