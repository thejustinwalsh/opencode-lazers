import { FallowAcceptance } from "../audit/contract.ts"
import { renderNotice } from "../audit/fallow-render.ts"
import { ScopeReport, scopeNotice } from "./scope.ts"
import {
  HEALTH_CHECK_STATUS,
  RECOVERY_BUNDLE_STATUS,
  healthCheckText,
  recoveryBundleText,
} from "./recovery-bundle.ts"
import { runbook, type Delivery } from "../guidance/index.ts"
import { DIVERGENCE_REASON_PREFIX } from "./scope.ts"
import { noticeMarker } from "./notice-marker.ts"

/**
 * Where the situational runbooks of a notice come from: `delivery` tracks what the receiving
 * session already holds (absent: every opening event carries its full runbook), `planID` scopes
 * the once-per-plan ones.
 */
export type NoticeGuidance = { delivery?: Delivery; planID?: string }

function suppressionRelated(fallow: unknown): boolean {
  const parsed = FallowAcceptance.safeParse(fallow)
  if (!parsed.success) return false
  return (
    parsed.data.package.findings.some(
      (finding) => finding.suppression !== undefined || finding.rule.includes("suppression"),
    ) || (parsed.data.dispositions ?? []).some((item) => item.disposition === "suppressed")
  )
}

function suppressionGuidance(guidance: NoticeGuidance | undefined): string {
  return `\n${guidance?.delivery ? guidance.delivery.once("fallow-suppressions", guidance.planID ?? "") : runbook("fallow-suppressions")}`
}

/** Human action beside durable machine identity, without replaying full check logs. */
export function outcomeText(serialized: string, project?: string, guidance?: NoticeGuidance) {
  const payload = JSON.parse(serialized)
  let action: string
  switch (payload.status) {
    case RECOVERY_BUNDLE_STATUS:
      return recoveryBundleText(serialized)
    case HEALTH_CHECK_STATUS:
      return healthCheckText(serialized)
    case "architect-handoff": {
      const listedPlans = Array.isArray(payload.workPlanIDs) ? payload.workPlanIDs : payload.planIDs
      const planIDs = Array.isArray(listedPlans)
        ? listedPlans.filter((id: unknown): id is string => typeof id === "string")
        : [payload.planID].filter((id: unknown): id is string => typeof id === "string")
      const continuity =
        typeof payload.continuity === "object" && payload.continuity !== null
          ? (payload.continuity as Record<string, unknown>)
          : {}
      const decisions = Array.isArray(continuity.decisions)
        ? continuity.decisions.filter((item: unknown): item is string => typeof item === "string")
        : []
      const unresolvedQuestions = Array.isArray(continuity.unresolvedQuestions)
        ? continuity.unresolvedQuestions.filter(
            (item: unknown): item is string => typeof item === "string",
          )
        : []
      return [
        "LAZERS Architect continuity handoff",
        `Purpose: ${typeof payload.label === "string" ? payload.label : "Continue the existing project work"}`,
        `Previous session: ${String(payload.predecessorSessionID ?? "unknown")}.`,
        `Plans requiring work: ${planIDs.join(", ") || "none"}.`,
        ...(decisions.length
          ? ["Recorded decisions:", ...decisions.map((item) => `- ${item}`)]
          : []),
        ...(unresolvedQuestions.length
          ? ["Unresolved questions:", ...unresolvedQuestions.map((item) => `- ${item}`)]
          : []),
        "Read current state with lz-inspect-plan for the listed plans and continue their pending work. Recover failed attempts through runtime controls; preserve active workers.",
      ].join("\n")
    }
    case "task-accepted":
      action =
        "Review the accepted task artifact now. If the implementation needs changes, use request-changes with the taskID and concrete feedback. Runtime routes the same task to its worker and checks the new submission. Otherwise integrate the reviewed result through runtime commands and continue the existing backlog. Do not disturb unrelated active workers."
      break
    case "accepted":
      action =
        "Review the accepted result and follow the plan's landing targets. Record each verified task landing for separate PRs, or record plan integration for a combined target."
      break
    case "publication-refresh":
      action = payload.candidate
        ? "The runtime prepared a clean merge with the current remote base. Review the candidate, advance the target without rewriting the published branch, then record the reviewed landing to resume publication."
        : "The remote base advanced and the runtime could not prepare a clean candidate. Inspect and repair the merge in the bound task; request an agent to resolve conflicts and re-review the resulting head."
      break
    case "pr-merged":
      action =
        "GitHub confirmed the PR merge. Inspect the landing task with lz-get-task and record the verified integration. For separate task PRs, record each task landing. Once all are recorded, runtime closes a multi-target plan and starts native cleanup. Record plan integration for a combined landing."
      break
    case "dispatch-resumed":
    case "dependency-resolved":
      action =
        "The recorded wait has cleared. Continue the existing plan; running workers and retained work are unchanged."
      break
    case "queue-review":
      action =
        "Unblock the queue now. Inspect the listed plans with lz-inspect-plan, act through lz-plan-command, and verify eligible work can start. Own sequencing, parallelism, and retries. If stuck, use the native question tool to state the blocker and next action and ask for the human input needed."
      break
    case "takeover-ready":
    case "takeover-continued":
      action =
        "Finish the taken-over task yourself in its workspace: read its commits and uncommitted work with lz-inspect-plan, commit there, then submit with lz-plan-command takeover-submit. If stuck, use the native question tool to state the blocker and next action and ask for the human input needed."
      break
    case "blocked":
      action =
        "Unblock this plan now. Verify the cause with lz-inspect-plan, reconcile uncertain effects, and apply an allowed lz-plan-command. Confirm work can proceed. If stuck, use the native question tool to state the blocker and next action and ask for the human input needed."
      break
    case "retained-verification-failed":
      action =
        "The retained verification did not pass; its reason is in the notice. Inspect the operation and its receipts with lz-inspect-plan, fix the cause (retained-repair for a defect in the candidate, or a corrected check or environment), then run verify-retained again on the commit. Nothing is waiting on the failed call. If stuck, use the native question tool to state the blocker and next action and ask for the human input needed."
      break
    case "integration-review":
      action =
        "Read the Auditor's review with lz-integration-review inspect. Complete and acceptable: merge its final commit into the target, then record integrated with your reason. For an implementation change, use lz-plan-command request-changes with the participating taskID and the finding. Resume the Auditor only for missing review evidence."
      break
    case "cleanup-blocked":
      action =
        "Cleanup retries on its own when the observed facts change (a running shell ends, the worker goes idle, the worktree becomes clean or its commits are contained in the checkout). Resolve the reported worktree blocker and let runtime retry cleanup. Use the native question tool when a decision requires human input."
      break
    case "cancelled":
      action =
        "Review the cancelled plan and retained work; decide whether to leave it stopped or explicitly resume/retry through runtime commands. Do not redispatch cancelled work automatically."
      break
    default:
      action = "Recorded runtime update; no automatic action is requested."
  }
  if (
    payload.status === "blocked" &&
    String(payload.reason ?? "").startsWith(DIVERGENCE_REASON_PREFIX)
  )
    action += `\n${runbook("scope-divergence")}`
  if (payload.status === "task-accepted" && payload.fallow) {
    action += fallowNotice(payload.fallow)
    if (suppressionRelated(payload.fallow)) action += suppressionGuidance(guidance)
  }
  if (payload.status === "task-accepted" && payload.scope) {
    const scope = ScopeReport.safeParse(payload.scope)
    if (scope.success) action += scopeNotice(scope.data)
  }
  if (payload.status === "accepted" && payload.fallow) {
    const notice = planFallowNotice(payload.fallow)
    action += notice
    if (notice && suppressionRelated(payload.fallow)) action += suppressionGuidance(guidance)
  }
  const evidence = Array.isArray(payload.evidence)
    ? payload.evidence.map((check: unknown) =>
        typeof check === "object" && check !== null && "id" in check ? check.id : check,
      )
    : payload.evidence
  const planID = typeof payload.planID === "string" ? payload.planID : guidance?.planID
  const marker = planID
    ? noticeMarker({
        kind: String(payload.status ?? "update"),
        plan: planID,
        ...(typeof payload.version === "number" ? { v: payload.version } : {}),
        ...(payload.status === "task-accepted" && typeof payload.taskID === "string"
          ? { task: payload.taskID }
          : {}),
      })
    : undefined
  return `LAZERS outcome${project ? ` · ${project}` : ""}\n${marker ? `${marker}\n` : ""}${action}\n${JSON.stringify({ ...payload, ...(evidence ? { evidence } : {}) })}`
}

/**
 * One notice for everything pending on an Architect session: the latest outcome
 * of each plan, never one message per change.
 */
export function coalescedOutcomeText(
  entries: ReadonlyArray<{ planID: string; payload: string }>,
  project?: string,
  delivery?: Delivery,
) {
  const guidanceFor = (planID: string): NoticeGuidance => ({
    planID,
    ...(delivery ? { delivery } : {}),
  })
  if (entries.length === 1)
    return outcomeText(entries[0]!.payload, project, guidanceFor(entries[0]!.planID))
  const plans = new Set(entries.map((entry) => entry.planID)).size
  return [
    `LAZERS outcomes${project ? ` · ${project}` : ""}: ${entries.length} updates across ${plans} ${plans === 1 ? "plan" : "plans"}, the latest state of each`,
    ...entries.map(
      (entry) =>
        `--- plan ${entry.planID} ---\n${outcomeText(entry.payload, project, guidanceFor(entry.planID))}`,
    ),
  ].join("\n\n")
}

/** Remaining Fallow findings of an accepted task and what the repair did, from the typed package. */
function fallowNotice(fallow: unknown): string {
  const parsed = FallowAcceptance.safeParse(fallow)
  return parsed.success ? `\n${renderNotice(parsed.data.package, parsed.data.dispositions)}` : ""
}

/** The task(s) a plan-level finding is attributed to, for the Architect to send it back to. */
function taskReference(item: { taskID?: unknown; taskIDs?: unknown }): string {
  const ids = Array.isArray(item.taskIDs)
    ? item.taskIDs.filter((id): id is string => typeof id === "string")
    : typeof item.taskID === "string"
      ? [item.taskID]
      : []
  return ids.length ? ` (${ids.length > 1 ? "tasks" : "task"} ${ids.join(", ")})` : ""
}

/** Findings only the combined plan shows, such as two tasks that each added the same helper. */
function planFallowNotice(fallow: unknown): string {
  const parsed = FallowAcceptance.safeParse(fallow)
  if (!parsed.success) return ""
  const { package: pkg, dispositions } = parsed.data
  if (!pkg.findings.length && !pkg.config.classesNotChecked.length && !dispositions?.length)
    return ""
  const report = renderNotice(pkg, dispositions, taskReference)
  return `\nFallow audit of the combined plan, verdict ${pkg.verdict} (${pkg.findings.length} findings):\n${report}\nThe plan is accepted.${pkg.findings.some((item) => item.attribution !== "inherited") ? " Send a finding back to the named task, submit a cleanup task, or accept it." : ""}`
}
