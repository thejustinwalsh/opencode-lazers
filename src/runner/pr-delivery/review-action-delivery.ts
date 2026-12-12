import { githubRepositoryFromRemote } from "../../projects/github-remote.ts"
import type { PrReviewAction, PrReviewActionLease } from "./review-watch.ts"
import { nativeSessionHasActivity, type RunnerHost, type HostSession } from "../host.ts"
import type { RunnerStore } from "../store.ts"

export type ReviewActionDeliveryResult = "delivered" | "retry"

export type ReviewActionDeliveryRuntime = {
  directory: string
  projectID: string
  store: RunnerStore
  host: RunnerHost
  onCheckDelivered?: (id: string, sessionID: string) => void
  validArchitect: (session: HostSession | null | undefined) => boolean
}

type TaskBinding = { planID: string; sessionID: string }

export function taskBinding(
  runtime: Pick<ReviewActionDeliveryRuntime, "directory" | "store">,
  taskID: string,
  targetID: string,
): TaskBinding | undefined {
  return runtime.store.read(
    (db) =>
      db
        .query<TaskBinding, [string, string, string, string, string, string]>(
          `WITH review_binding AS (
           SELECT r.plan_id AS planID,p.owner AS sessionID,r.updated_at AS sortOrder,0 AS sourceOrder
           FROM runner_integration_reviews r JOIN runner_plans p ON p.id=r.plan_id AND p.project_directory=r.project_directory
           WHERE r.project_directory=? AND r.target_id=?
             AND r.state NOT IN ('superseded')
             AND EXISTS (SELECT 1 FROM json_each(r.task_ids_json) task WHERE task.value=?)
         ), plan_binding AS (
           SELECT p.id AS planID,p.owner AS sessionID,n.spec_revision AS sortOrder,1 AS sourceOrder
           FROM code_review_integration_target_tasks target_task
           JOIN runner_nodes n ON n.task_id=target_task.task_id
           JOIN runner_plans p ON p.id=n.plan_id AND p.project_directory=target_task.project_directory
           WHERE target_task.project_directory=? AND target_task.target_id=?
             AND target_task.task_id=?
         )
         SELECT planID,sessionID FROM (
           SELECT planID,sessionID,sortOrder,sourceOrder FROM review_binding
           UNION ALL
           SELECT planID,sessionID,sortOrder,sourceOrder FROM plan_binding
         ) ORDER BY sourceOrder,sortOrder DESC,planID DESC LIMIT 1`,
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
  if (action.kind === "feedback") {
    const source = githubRepositoryFromRemote(action.pullRequestURL.replace(/\/pull\/\d+\/?$/, ""))
    const [host, owner, repo] = source?.split("/") ?? []
    const read = `gh api --hostname ${host} --paginate repos/${owner}/${repo}`
    const pr = action.pullRequestNumber
    const commands = source
      ? [
          `${read}/pulls/${pr}/reviews --jq '.[] | {id,user:.user.login,state,commit_id,body,html_url}'`,
          `${read}/pulls/${pr}/comments --jq '.[] | {id,in_reply_to_id,pull_request_review_id,path,line,user:.user.login,body,html_url}'`,
          `${read}/issues/${pr}/comments --jq '.[] | {id,user:.user.login,body,html_url}'`,
        ]
      : []
    return [
      `LAZERS ${prefix}: ${target} (${action.pullRequestURL}) at ${action.head}`,
      `Action ${action.id}, task ${action.taskID}`,
      action.brief,
      "The items above contain the reviewer’s full text. Check GitHub for later edits and replies before answering. The commands below fetch review bodies, inline threads and the PR conversation. Match items by ID and inline replies by in_reply_to_id.",
      ...commands,
    ].join("\n")
  }
  if (action.kind === "checkFailed")
    return `LAZERS: ${prefix}: ${target} (${action.pullRequestURL}) at ${action.head}.\n${action.brief}\nYou own this CI fix. Inspect all failed checks. Fix PR regressions on this branch. If an unrelated failure reproduces on the remote default branch, create a linked task and separate fix PR from that base and enroll it in PR Watch. Keep this PR pending until GitHub shows the fix merged. Update this branch, verify it and publish the correction. Keep the accepted Implementor out of this turn. For a test-only or trivial fix, use your judgment about audit. Request an Auditor for independent review or a Verifier for PR evidence when needed. Finish through lz-complete-architect-task with actionID ${action.id}, taskID ${action.taskID}, commit (the current PR head), summary, and outcome fixed, request-audit, or request-verification. A note to another agent leaves this action open.`
  const next =
    action.kind === "mergeReady"
      ? "Read the current delivery with lz-get-task. If the user already authorized this landing, verify the current comparison and complete the merge through the existing controls. Ask only about missing authority or a material decision. If the PR already merged, continue with integration and cleanup."
      : "Inspect the current task and GitHub state before acting."
  return `LAZERS ${prefix}: ${target} (${action.pullRequestURL}) at ${action.head}\nAction ${action.id}\n${action.brief}\nCommand: lz-get-task ${action.taskID}. ${next}`
}

function requiresWake(action: PrReviewAction): boolean {
  return action.kind !== "humanReviewReady"
}

function canSubmit(
  runtime: ReviewActionDeliveryRuntime,
  action: PrReviewAction,
  selected: TaskBinding,
  resume: boolean,
): boolean {
  if (runtime.store.architectContactPaused()) return false
  const current = taskBinding(runtime, action.taskID, action.targetID)
  return (
    current?.planID === selected.planID &&
    current.sessionID === selected.sessionID &&
    (!resume || !runtime.store.effectiveDispatchPause(selected.planID))
  )
}

/**
 * Deliver one watcher action to the task's existing Architect binding.
 * Missing bindings and missing sessions retry. This function never creates or rebinds a session.
 */
export async function deliverReviewAction(
  runtime: ReviewActionDeliveryRuntime,
  action: PrReviewAction,
  signal: AbortSignal,
  lease?: PrReviewActionLease,
): Promise<ReviewActionDeliveryResult> {
  lease?.assertCurrent()
  signal.throwIfAborted()
  if (runtime.store.architectContactPaused()) return "retry"
  const binding = taskBinding(runtime, action.taskID, action.targetID)
  if (!binding) return "retry"
  const session = await runtime.host.session(binding.sessionID)
  lease?.assertCurrent()
  signal.throwIfAborted()
  if (!session || !runtime.validArchitect(session)) return "retry"
  const resume = requiresWake(action)
  if (resume && (nativeSessionHasActivity(session) || session.turn?.state === "pending"))
    return "retry"
  if (!canSubmit(runtime, action, binding, resume)) return "retry"
  try {
    lease?.assertCurrent()
    signal.throwIfAborted()
    await runtime.host.notify(
      {
        sessionID: session.id,
        id: `msg_lazers_review_${action.id}`,
        text: notificationText(action),
        resume,
      },
      () => {
        lease?.assertCurrent()
        signal.throwIfAborted()
        if (!canSubmit(runtime, action, binding, resume))
          throw new Error("PR review action delivery authority changed")
      },
    )
    lease?.assertCurrent()
    signal.throwIfAborted()
    if (action.kind === "checkFailed") runtime.onCheckDelivered?.(action.id, session.id)
    return "delivered"
  } catch {
    return "retry"
  }
}
