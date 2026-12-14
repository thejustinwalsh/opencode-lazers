import { landingBindingIn } from "./landing-binding.ts"
import type { PrReviewAction, PrReviewActionLease } from "./review-watch.ts"
import { nativeSessionHasActivity, type RunnerHost, type HostSession } from "../host.ts"
import type { RunnerStore } from "../store.ts"

export const reviewActionInputPrefix = "msg_lazers_review_"

export type ReviewActionDeliveryResult = "delivered" | "retry" | { waitingForInput: string }

export type ReviewActionDeliveryRuntime = {
  directory: string
  projectID: string
  store: RunnerStore
  host: RunnerHost
  onCheckDelivered?: (id: string, sessionID: string) => void
  validArchitect: (session: HostSession | null | undefined) => boolean
}

type TaskBinding = { planID: string; sessionID: string; cancelled: boolean }

export function taskBinding(
  runtime: Pick<ReviewActionDeliveryRuntime, "directory" | "store">,
  taskID: string,
  targetID: string,
): TaskBinding | undefined {
  return runtime.store.read((db) => landingBindingIn(db, runtime.directory, targetID, taskID))
}

/** Move the existing follow-up forward when the Architect ends the original feedback turn. */
export async function expediteFeedbackFollowUp(
  runtime: Pick<ReviewActionDeliveryRuntime, "directory" | "projectID" | "store" | "host">,
  sessionID: string,
  now: () => number,
  signal: AbortSignal,
): Promise<boolean> {
  const { directory, store } = runtime
  if (signal.aborted || store.architectContactPaused()) return false
  const pending = `project_directory=? AND disposition IS NULL AND due_at>?
    AND json_extract(action_json,'$.kind')='feedback'
    AND json_extract(action_json,'$.followUp')=1`
  if (
    !store.read((db) =>
      db
        .query(`SELECT 1 FROM runner_pr_review_actions WHERE ${pending} LIMIT 1`)
        .get(directory, now()),
    )
  )
    return false
  const session = await runtime.host.session(sessionID, { messages: true })
  const inputID = session?.turn?.inputID
  if (
    signal.aborted ||
    store.architectContactPaused() ||
    !session ||
    session.archived ||
    session.projectID !== runtime.projectID ||
    session.agent !== "architect" ||
    session.turn?.state !== "completed" ||
    nativeSessionHasActivity(session) ||
    !inputID?.startsWith(reviewActionInputPrefix)
  )
    return false
  const actionID = inputID.slice(reviewActionInputPrefix.length)
  return store.atomic((db) => {
    const at = now()
    const action = db
      .query<{ target_id: string; task_id: string }, [string, string, number]>(
        `SELECT target_id,json_extract(action_json,'$.taskID') AS task_id
       FROM runner_pr_review_actions WHERE id=? AND ${pending}`,
      )
      .get(actionID, directory, at)
    if (!action) return false
    const binding = landingBindingIn(db, directory, action.target_id, action.task_id)
    if (
      !binding ||
      binding.cancelled ||
      binding.sessionID !== sessionID ||
      store.effectiveDispatchPause(binding.planID)
    )
      return false
    return (
      db.query("UPDATE runner_pr_review_actions SET due_at=? WHERE id=?").run(at, actionID)
        .changes > 0
    )
  })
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
    return [
      `LAZERS ${prefix}: ${target} (${action.pullRequestURL}) at ${action.head}`,
      `Action ${action.id}, task ${action.taskID}`,
      action.brief,
      "Resolve in-scope feedback under the existing delivery authorization. Use OpenCode’s question tool if a material product decision or access is missing.",
      "Check for later replies. Answer each listed item on GitHub, replying inline in its original thread. Record its fix or pass and reply permalink with lz-stack acknowledge-feedback.",
    ].join("\n")
  }
  if (action.kind === "checkFailed")
    return `LAZERS: ${prefix}: ${target} (${action.pullRequestURL}) at ${action.head}.\n${action.brief}\nYou own this CI fix. Inspect all failed checks. Fix PR regressions on this branch. If an unrelated failure reproduces on the remote default branch, create a linked task and separate fix PR from that base and enroll it in PR Watch. Keep this PR pending until GitHub shows the fix merged. Update this branch, verify it and publish the correction. Keep the accepted Implementor out of this turn. For a test-only or trivial fix, use your judgment about audit. Request an Auditor for independent review or a Verifier for PR evidence when needed. Finish through lz-complete-task with actionID ${action.id}, taskID ${action.taskID}, commit (the current PR head), summary, and outcome fixed, request-audit, or request-verification. A note to another agent leaves this action open.`
  const next =
    action.kind === "mergeReady"
      ? "If the user already authorized this landing, verify the current comparison and complete the merge through the existing controls. Ask only about missing authority or a material decision. If the PR already merged, continue with integration and cleanup."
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
    !current.cancelled &&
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
  if (resume && session.pendingForms) return { waitingForInput: session.id }
  if (resume && (nativeSessionHasActivity(session) || session.turn?.state === "pending"))
    return "retry"
  if (!canSubmit(runtime, action, binding, resume)) return "retry"
  try {
    lease?.assertCurrent()
    signal.throwIfAborted()
    await runtime.host.notify(
      {
        sessionID: session.id,
        id: `${reviewActionInputPrefix}${action.id}${action.followUp ? "_followup" : ""}`,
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
