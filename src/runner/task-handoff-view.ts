import type { TaskHandoff } from "../tasks/handoff-contract.ts"
import { taskPhaseAction, type TaskPhase } from "./lifecycle-machines.ts"

export function nextDuty(
  phase: TaskPhase,
  role: string,
  delivery?: NonNullable<TaskHandoff["target"]>["delivery"],
): TaskHandoff["nextDuty"] {
  if (phase === "available" && delivery) {
    if (delivery.state === "closed" || delivery.state === "reconcile")
      return {
        role: "architect",
        action: "inspectPullRequest",
        brief:
          delivery.reason ??
          `Inspect PR #${delivery.pullRequestNumber} and decide whether to reopen or replan it.`,
      }
    if (delivery.state === "merged")
      return {
        role: "runtime",
        action: "delivered",
        brief: `GitHub confirmed delivery of PR #${delivery.pullRequestNumber}.`,
      }
    if (delivery.review) {
      const { state, brief } = delivery.review
      const role = ["feedback", "checkFailed", "reviewSetup"].includes(state)
        ? "architect"
        : state === "humanReviewReady" || state === "mergeReady"
          ? "user"
          : "runtime"
      return { role, action: state, brief }
    }
    return {
      role: "runtime",
      action: "observePullRequest",
      brief: `Follow PR #${delivery.pullRequestNumber} on GitHub until its merge is confirmed.`,
    }
  }
  const action = taskPhaseAction(phase)!
  const runtime = (brief: string) => ({ role: "runtime", action, brief })
  switch (action) {
    case "admitWorker":
      return runtime(
        "No operation holds this task. The scheduler checks the plan, dependencies and capacity before assigning work.",
      )
    case "promptWorker":
      return {
        role,
        action,
        brief: "The scheduler delivers this assignment to the bound worker session.",
      }
    case "observeWorker":
      return {
        role,
        action,
        brief:
          "The bound worker owns this turn. The runtime observes its result and the settlement of its assigned input.",
      }
    case "runChecks":
      return runtime(
        "The runtime runs the current worker's checks and returns the outcome through the assignment's completion contract.",
      )
    case "runCombinedChecks":
      return runtime("The runtime checks the combined candidate and records the outcome.")
    case "verifyRetained":
      return runtime(
        "The runtime checks the retained work and returns control when the verification operation settles.",
      )
    case "promptAuditor":
      return {
        role,
        action,
        brief: "The scheduler delivers the review round to the bound Auditor session.",
      }
    case "observeAuditor":
      return {
        role,
        action,
        brief:
          "The bound Auditor owns the review turn and reports through lz-report-integration-review.",
      }
    case "settleReview":
      return runtime(
        "The runtime waits for the Auditor's exact native input and outstanding work to settle.",
      )
    case "retireReview":
      return runtime(
        "The runtime waits for the superseded review session to become quiet before releasing its resources.",
      )
    case "askArchitect":
      return {
        role,
        action,
        brief:
          phase === "auditWaiting"
            ? "The bound Architect has a review round awaiting a start, resume or disposition."
            : "The bound Architect decides the next action from the settled Auditor report and its recorded findings.",
      }
    case "cleanWorkspace":
      return runtime(
        "The runtime reconciles outstanding resource blockers before removing the workspace.",
      )
  }
}

function landingTarget({ target, binding }: TaskHandoff) {
  if (!target) return undefined
  const destination = `Landing target ${target.branch} → ${target.baseBranch}${target.pullRequest ? ` · ${target.pullRequest.url}` : ""}`
  if (!target.landingTaskID) return destination
  const owner = target.landingTaskID === binding.taskID ? "this task" : target.landingTaskID
  const publication = target.publication
  const status = publication
    ? ` · publication ${publication.state} at ${publication.reviewedCommit}${publication.reason ? ` · ${publication.reason}` : ""}${publication.nextAttemptAt !== null && publication.state !== "published" ? ` · next attempt ${new Date(publication.nextAttemptAt).toISOString()}` : ""}`
    : ""
  const delivery = target.delivery
  const stack =
    delivery && delivery.currentStackNumber !== target.stack?.stackNumber ? undefined : target.stack
  const membership = [
    delivery &&
      `PR delivery ${delivery.state} · observed base ${delivery.currentBaseBranch ?? "pending"}`,
    delivery?.currentBelowPullRequest && `parent PR #${delivery.currentBelowPullRequest}`,
    delivery?.currentAbovePullRequest && `child PR #${delivery.currentAbovePullRequest}`,
    delivery?.lastStackNumber &&
      delivery.lastStackNumber !== delivery.currentStackNumber &&
      `previous stack #${delivery.lastStackNumber}`,
    delivery?.reason,
    stack &&
      `GitHub stack #${stack.stackNumber} · PR #${stack.memberPullRequest ?? "?"} ${stack.memberState ?? "awaiting observation"}${stack.topPullRequest ? ` · top #${stack.topPullRequest}` : ""}`,
    stack?.lastError && `stack watch: ${stack.lastError}`,
    stack?.selectedUpper && `selected through PR #${stack.selectedUpper}`,
  ].filter(Boolean)
  return `${destination}${membership.length ? " · " + membership.join(" · ") : ""} · ${target.remote}=${target.repository} · landing owner ${owner} · merge ${target.mergePolicy}${target.stackPolicy === "together" ? " · land together" : ""}${status}`
}

function retainedWorkspace(target: TaskHandoff["retainedWorkspace"]) {
  if (!target) return undefined
  const drift = target.dirtyPaths.length
    ? ` · unapproved edits: ${target.dirtyPaths.join(", ")}`
    : ""
  const base = target.driftUnknown
    ? " · drift could not be observed"
    : target.headChanged
      ? " · source head advanced"
      : ""
  return `Workspace retained at handoff ${target.directory} · approved commit ${target.approvedArtifact}${base}${drift}`
}

/** The exact brief used by a subsequent role; it points back to the durable task read. */
export function renderTaskHandoff(handoff: TaskHandoff): string {
  const { binding, acceptedResult, integrationReview, nextDuty } = handoff
  const route = binding.completion
  const summary = acceptedResult?.result?.summary
  const report = integrationReview?.report
  const packet = integrationReview?.completion?.packet ?? acceptedResult?.packet
  const openFindings = report?.findings.filter((finding) => finding.disposition === "open") ?? []
  return [
    `LAZERS task handoff · ${binding.taskID}`,
    `Phase ${binding.phase} · operation ${binding.operationID ?? "none"} · session ${binding.sessionID ?? "unassigned"}`,
    landingTarget(handoff),
    handoff.stackRelations?.reviewedParentTaskID &&
      `Stack parent task ${handoff.stackRelations.reviewedParentTaskID} supplies the reviewed base.`,
    handoff.stackRelations?.reviewedChildTaskIDs.length &&
      `Stack child tasks ${handoff.stackRelations.reviewedChildTaskIDs.join(", ")}.`,
    retainedWorkspace(handoff.retainedWorkspace),
    handoff.acceptedResult?.artifact &&
      handoff.acceptedResult.artifact !== handoff.retainedWorkspace?.approvedArtifact &&
      `Approved commit ${handoff.acceptedResult.artifact}`,
    `Architect for decisions: ${binding.architectSessionID}`,
    `Task ${handoff.taskState} · plan ${handoff.planState}${handoff.reason ? " · " + handoff.reason : ""}`,
    handoff.lastFailure &&
      `Previous attempt ${handoff.lastFailure.attemptID} stopped on a mechanical failure: ${handoff.lastFailure.feedback}`,
    `${nextDuty.role}: ${nextDuty.brief}`,
    route &&
      `Completion stage ${route.routeState} · failures ${route.failureCount}/${route.failureLimit}${route.feedback ? " · " + route.feedback : ""}`,
    acceptedResult &&
      `Accepted attempt ${acceptedResult.attemptID}${summary ? " · " + summary : ""}`,
    ...(acceptedResult?.result?.evidence ?? []).map((evidence) => `Accepted evidence: ${evidence}`),
    ...(acceptedResult?.result?.findings ?? []).map((finding) => `Audit finding: ${finding}`),
    ...(acceptedResult?.result?.observations ?? []).map(
      (observation) => `Verification observation: ${observation}`,
    ),
    acceptedResult?.result?.decision && `Architect decision: ${acceptedResult.result.decision}`,
    integrationReview &&
      `Review ${integrationReview.reviewID} · ${integrationReview.state}${report?.finalCommit ? " · reviewed commit " + report.finalCommit : ""}`,
    ...openFindings.map((finding) => `Open audit finding ${finding.id}: ${finding.summary}`),
    ...(report?.fixes ?? []).map((fix) => `Review fix ${fix.commit}: ${fix.summary}`),
    ...(report?.checks ?? []).map((check) => `Review check ${check.id}: ${check.evidence ?? ""}`),
    ...(report?.concerns ?? []).map((concern) => `Review concern: ${concern}`),
    ...(integrationReview?.problems ?? []).map((problem) => `Review issue: ${problem}`),
    packet && `Agent recommendation: ${packet.recommendations}`,
    "Read the full task and evidence with lz-get-task.",
  ]
    .filter(Boolean)
    .join("\n")
}

/** The worker already has its role and workspace in the assignment. Keep this routing view to
 * durable identity and workspace facts. The full handoff carries authored result content. */
export function renderCompactTaskHandoff(handoff: TaskHandoff): string {
  const { binding } = handoff
  return [
    `LZ phase=${binding.phase} op=${binding.operationID ?? "none"} ses=${binding.sessionID ?? "unassigned"} arch=${binding.architectSessionID}`,
    landingTarget(handoff),
    handoff.stackRelations?.reviewedParentTaskID &&
      `stack-parent=${handoff.stackRelations.reviewedParentTaskID}`,
    handoff.stackRelations?.reviewedChildTaskIDs.length &&
      `stack-children=${handoff.stackRelations.reviewedChildTaskIDs.join(",")}`,
    retainedWorkspace(handoff.retainedWorkspace),
    handoff.acceptedResult?.artifact &&
      handoff.acceptedResult.artifact !== handoff.retainedWorkspace?.approvedArtifact &&
      `Approved commit ${handoff.acceptedResult.artifact}`,
  ]
    .filter(Boolean)
    .join("\n")
}
