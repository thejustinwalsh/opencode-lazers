import type { PrReviewAction } from "./review-watch.ts"
import type { RunnerHost, HostSession } from "../host.ts"
import type { RunnerStore } from "../store.ts"

export type ReviewActionDeliveryResult = "delivered" | "retry"

export type ReviewActionDeliveryRuntime = {
  directory: string
  projectID: string
  store: RunnerStore
  host: RunnerHost
  validArchitect: (session: HostSession | null | undefined) => boolean
}

type TaskBinding = { planID: string; sessionID: string }

function taskBinding(
  runtime: ReviewActionDeliveryRuntime,
  taskID: string,
  targetID: string,
): TaskBinding | undefined {
  return runtime.store.read(
    (db) =>
      db
        .query<TaskBinding, [string, string, string, string, string, string]>(
          `WITH review_binding AS (
           SELECT r.plan_id AS planID,r.architect_session_id AS sessionID,r.updated_at AS updatedAt,0 AS sourceOrder
           FROM runner_integration_reviews r
           WHERE r.project_directory=? AND r.target_id=?
             AND r.state NOT IN ('superseded')
             AND EXISTS (SELECT 1 FROM json_each(r.task_ids_json) task WHERE task.value=?)
         ), plan_binding AS (
           SELECT p.id AS planID,p.owner AS sessionID,p.updated_at AS updatedAt,1 AS sourceOrder
           FROM code_review_integration_target_tasks target_task
           JOIN runner_nodes n ON n.task_id=target_task.task_id
           JOIN runner_plans p ON p.id=n.plan_id
           WHERE target_task.project_directory=? AND target_task.target_id=?
             AND target_task.task_id=?
         )
         SELECT planID,sessionID FROM (
           SELECT planID,sessionID,updatedAt,sourceOrder FROM review_binding
           UNION ALL
           SELECT planID,sessionID,updatedAt,sourceOrder FROM plan_binding
         ) ORDER BY sourceOrder,updatedAt DESC,planID DESC LIMIT 1`,
        )
        .get(runtime.directory, targetID, taskID, runtime.directory, targetID, taskID) ?? undefined,
  )
}

function notificationText(action: PrReviewAction): string {
  const target = `PR #${action.pullRequestNumber}`
  const prefix =
    action.kind === "feedback"
      ? "Reviewer feedback needs attention"
      : action.kind === "checkFailed"
        ? "A required PR check failed"
        : action.kind === "humanReviewReady"
          ? "This PR is ready for human review"
          : action.kind === "mergeReady"
            ? "This PR is ready to merge"
            : "The PR review setup changed"
  return `LAZERS ${prefix}: ${target}\nAction ${action.id}\n${action.brief}\nCommand: lz-get-task ${action.taskID}. Inspect the current task and GitHub state before acting.`
}

function shouldResume(action: PrReviewAction, session: HostSession): boolean {
  if (action.kind === "humanReviewReady" || action.kind === "mergeReady") return false
  return (
    !session.busy &&
    !session.pendingInput &&
    !(session.pendingForms ?? 0) &&
    !(session.pendingPermissions ?? 0)
  )
}

function requiresWake(action: PrReviewAction): boolean {
  return action.kind === "feedback" || action.kind === "checkFailed"
}

/**
 * Deliver one watcher action to the task's existing Architect binding.
 * Missing bindings and missing sessions retry. This function never creates or rebinds a session.
 */
export async function deliverReviewAction(
  runtime: ReviewActionDeliveryRuntime,
  action: PrReviewAction,
  signal: AbortSignal,
): Promise<ReviewActionDeliveryResult> {
  signal.throwIfAborted()
  const binding = taskBinding(runtime, action.taskID, action.targetID)
  if (!binding) return "retry"
  const session = await runtime.host.session(binding.sessionID)
  if (!session || !runtime.validArchitect(session)) return "retry"
  if (requiresWake(action) && !shouldResume(action, session)) return "retry"
  signal.throwIfAborted()
  try {
    await runtime.host.notify({
      sessionID: session.id,
      id: `msg_lazers_review_${action.id}`,
      text: notificationText(action),
      resume: shouldResume(action, session),
    })
    return "delivered"
  } catch {
    return "retry"
  }
}
