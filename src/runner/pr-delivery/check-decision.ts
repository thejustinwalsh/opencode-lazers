import { z } from "zod"
import type { Database } from "bun:sqlite"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { submitTask } from "../../submission.ts"
import { gitAsync } from "../artifacts.ts"
import { nativeSessionHasActivity } from "../host.ts"
import type { TaskRuntime } from "../runtime.ts"
import type { observePullRequest } from "../stack-watch/host.ts"
import { taskStartPlanInput } from "../task-start.ts"
import { reviewActionInputPrefix, taskBinding } from "./review-action-delivery.ts"
import type { PrReviewAction } from "./review-watch.ts"
import { PrDeliveryStore } from "./store.ts"

export const PrCheckDecision = z.strictObject({
  actionID: z.uuid(),
  taskID: z.uuid(),
  commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  summary: z.string().trim().min(1),
  outcome: z.enum(["fixed", "request-audit", "request-verification"]),
})

type Decision = z.infer<typeof PrCheckDecision>
type Runtime = Pick<TaskRuntime, "store" | "directory" | "projectID" | "host" | "submitPlan">
type Receipt = Decision & { specialistTaskID?: string; planID?: string; next: string }

function current(runtime: Runtime, input: Decision, sessionID: string) {
  const row = runtime.store.read((db) =>
    db
      .query<{ action_json: string; response: string | null }, [string, string]>(
        "SELECT action_json,response FROM runner_pr_check_decisions WHERE project_directory=? AND action_id=?",
      )
      .get(runtime.directory, input.actionID),
  )
  if (!row) throw new Error("This PR check action was superseded or does not exist")
  const action = JSON.parse(row.action_json) as PrReviewAction
  const binding = taskBinding(runtime, input.taskID, action.targetID)
  if (action.taskID !== input.taskID || binding?.sessionID !== sessionID)
    throw new Error("This check belongs to a different task or bound Architect")
  const receipt: Receipt | undefined = row.response ? JSON.parse(row.response) : undefined
  if (receipt && (receipt.commit !== input.commit || receipt.outcome !== input.outcome))
    throw new Error("The Architect already recorded a different decision for this action")
  return { action, binding, receipt }
}

export async function completePrCheck(
  runtime: Runtime,
  input: Decision,
  sessionID: string,
  observe: typeof observePullRequest,
  signal?: AbortSignal,
) {
  const { action, receipt } = current(runtime, input, sessionID)
  if (receipt && (!receipt.planID || runtime.store.plan(receipt.planID)?.state !== "draft"))
    return receipt
  const deliveries = new PrDeliveryStore(runtime.store.repository)
  const pr = deliveries.read(runtime.directory, action.targetID)
  if (!pr || pr.taskID !== input.taskID || pr.pullRequestNumber !== action.pullRequestNumber)
    throw new Error("This task no longer tracks that PR")
  const remote = await observe(
    {
      directory: runtime.directory,
      repository: pr.repository,
      remote: pr.remote,
      pullRequest: pr.pullRequestNumber,
    },
    signal,
  )
  if (
    remote.repository !== pr.repository ||
    remote.number !== pr.pullRequestNumber ||
    remote.state !== "OPEN" ||
    remote.head !== input.commit ||
    remote.branch !== pr.branch ||
    remote.base !== pr.expectedBaseBranch
  )
    throw new Error("Inspect the current PR and submit its published head and target")
  if (input.outcome === "fixed" && input.commit === action.head)
    throw new Error("Publish the corrected commit before recording the fix")
  await gitAsync(runtime.directory, ["merge-base", "--is-ancestor", action.head, input.commit])
  function record(db: Database, extra: Partial<Receipt> = {}) {
    const fresh = current(runtime, input, sessionID)
    if (fresh.receipt) return fresh.receipt
    const targets = new CodeReviewIntegrationTargetStore(runtime.store.repository)
    const stored = targets.targetIn(db, action.targetID)
    const target = stored?.target
    const tracked = deliveries.read(runtime.directory, action.targetID)
    if (
      !target ||
      !tracked ||
      target.repository !== remote.repository ||
      target.branch !== remote.branch ||
      target.baseBranch !== remote.base ||
      target.pullRequest?.number !== remote.number ||
      !target.taskIDs.includes(action.taskID) ||
      ![action.head, input.commit].includes(stored.observedHead) ||
      ![action.head, input.commit].includes(tracked.reviewedHead) ||
      tracked.expectedBaseBranch !== remote.base
    )
      throw new Error("The tracked PR changed while recording the Architect decision")
    if (stored.observedHead !== input.commit)
      targets.advanceObservedHeadIn(db, action.targetID, action.head, input.commit)
    deliveries.bind({
      ...tracked,
      baseBranch: tracked.expectedBaseBranch,
      baseRevision: tracked.expectedBaseRevision,
      reviewedHead: input.commit,
    })
    const result: Receipt = {
      ...input,
      ...extra,
      next:
        input.outcome === "fixed"
          ? "End this turn. PR Watch will verify the checks on the published commit."
          : "End this turn. The runtime will deliver the specialist's result to the bound Architect.",
    }
    db.query("UPDATE runner_pr_check_decisions SET response=? WHERE action_id=?").run(
      JSON.stringify(result),
      action.id,
    )
    runtime.store.record(fresh.binding.planID, action.taskID, "PR_CHECK_DECISION", result)
    return result
  }
  if (input.outcome === "fixed") return runtime.store.atomic((db) => record(db))
  const role = input.outcome === "request-audit" ? "auditor" : "verifier"
  const requestID = "pr-check:" + action.id + ":" + role
  const parent = runtime.store.repository.get(action.taskID)
  if (!parent) throw new Error("The tracked task no longer exists")
  const proposal = submitTask(
    runtime.store.repository,
    {
      idempotencyKey: requestID,
      objective: `${role === "auditor" ? "Review" : "Verify"} the correction on PR #${pr.pullRequestNumber}. ${input.summary}`,
      classification: { taxonomy: "task-kind/v1", primaryKind: "testing" },
      constraints: [
        "Report findings or evidence suitable for the Architect to attach to the PR. Leave code changes to the Architect.",
      ],
      assumptions: [],
      exclusions: [],
      writeScope: [],
      guidance: action.brief,
      context: [{ reference: pr.pullRequestURL, revision: input.commit }],
      acceptance: [
        {
          id: "report",
          assertion:
            "The report identifies the checked commit and gives reproducible evidence or specific review findings.",
          evidence: [],
        },
      ],
      verification: [],
      requirements: { capabilities: [], skills: [], risk: "low" },
    },
    () => ({
      ...parent.provenance,
      sessionID,
      startingRevision: { kind: "git", commit: input.commit },
    }),
  )
  if (proposal.status !== "submitted")
    throw new Error("Could not record specialist task: " + JSON.stringify(proposal))
  const task = runtime.store.repository.get(proposal.taskID)!
  const plan = await runtime.submitPlan(
    {
      ...taskStartPlanInput(task, input.commit),
      requestID,
      workspaceMode: "isolated",
      nodes: [{ taskID: task.id, revision: task.revision, workerAgent: role }],
      dispositions: [
        {
          taskID: task.id,
          otherTaskID: action.taskID,
          relation: "supplements",
          rationale: "PR check follow-up on the tracked task",
        },
      ],
    },
    sessionID,
    (db, planID) => {
      record(db, { specialistTaskID: task.id, planID })
    },
  )
  const saved = current(runtime, input, sessionID).receipt
  if (!saved?.planID || runtime.store.plan(saved.planID)?.state === "draft")
    throw new Error("The specialist plan awaits admission: " + JSON.stringify(plan))
  return saved
}

function pendingReminder(runtime: Runtime, sessionID: string, actionID: string) {
  return runtime.store.read((db) =>
    db
      .query<{ action_json: string }, [string, string, string]>(
        "SELECT action_json FROM runner_pr_check_decisions WHERE project_directory=? AND notified_session=? AND action_id=? AND response IS NULL",
      )
      .get(runtime.directory, sessionID, actionID),
  )
}

function mayRemind(runtime: Runtime, action: PrReviewAction, sessionID: string) {
  if (runtime.store.architectContactPaused()) return false
  const binding = taskBinding(runtime, action.taskID, action.targetID)
  return binding?.sessionID === sessionID && !runtime.store.effectiveDispatchPause(binding.planID)
}

const staleReminder = Symbol("PR check reminder no longer eligible")

export async function remindPrCheck(runtime: Runtime, sessionID: string, signal?: AbortSignal) {
  if (signal?.aborted || runtime.store.architectContactPaused()) return false
  const pending = runtime.store.read((db) =>
    db
      .query(
        "SELECT 1 FROM runner_pr_check_decisions WHERE project_directory=? AND notified_session=? AND response IS NULL LIMIT 1",
      )
      .get(runtime.directory, sessionID),
  )
  if (!pending) return false
  const session = await runtime.host.session(sessionID, { messages: true })
  if (
    signal?.aborted ||
    !session ||
    session.archived ||
    session.agent !== "architect" ||
    session.projectID !== runtime.projectID ||
    session.turn?.state !== "completed" ||
    nativeSessionHasActivity(session)
  )
    return false
  const inputID = session.turn.inputID
  if (!inputID?.startsWith(reviewActionInputPrefix)) return false
  const actionID = inputID.slice(reviewActionInputPrefix.length)
  const row = pendingReminder(runtime, sessionID, actionID)
  if (!row) return false
  const a: PrReviewAction = JSON.parse(row.action_json)
  if (!mayRemind(runtime, a, sessionID)) return false
  try {
    await runtime.host.notify(
      {
        sessionID,
        id: "msg_lazers_check_reminder_" + a.id,
        resume: true,
        text: `The PR #${a.pullRequestNumber} check still needs your decision. Finish through lz-complete-task with taskID ${a.taskID}, actionID ${a.id}, the current published commit, summary and outcome fixed, request-audit or request-verification.`,
      },
      () => {
        if (
          signal?.aborted ||
          !pendingReminder(runtime, sessionID, actionID) ||
          !mayRemind(runtime, a, sessionID)
        )
          throw staleReminder
      },
    )
  } catch (error) {
    if (error !== staleReminder) throw error
    return false
  }
  return true
}
