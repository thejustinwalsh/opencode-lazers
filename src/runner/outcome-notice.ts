import type { Delivery } from "../guidance/index.ts"
import type { IntegrationReviewRecord } from "./integration-review/contract.ts"
import {
  boundReviewDecision,
  isReviewDecisionRow,
  reviewDecisionBrief,
  reviewDecisionNotice,
} from "./outcome-review-decision.ts"
import { outcomeTaskIDs } from "./outcome-streams.ts"
import { coalescedOutcomeText } from "./outcome.ts"
import { isRecoveryBundleRow } from "./recovery-bundle.ts"
import type { OutboxRow, RunnerStore } from "./store.ts"
import { taskHandoffBrief } from "./task-handoff-brief.ts"

/** Concise seed after a custom compaction; full contracts remain behind lz-get-task. */
function freshArchitectContext(store: RunnerStore, planID: string, taskIDs: readonly string[]) {
  const nodes = new Map(store.nodes(planID).map((node) => [node.task_id, node]))
  const tasks = taskIDs.map((taskID) => {
    const task = store.repository.get(taskID)
    const node = nodes.get(taskID)
    const objective = task?.proposal.objective.replace(/\s+/g, " ").trim()
    return [
      `- ${taskID}: ${objective || "read the current task contract"}`,
      `node=${node?.state ?? "unknown"}${node?.reason ? ` (${node.reason})` : ""}`,
    ].join(" · ")
  })
  return [
    "LAZERS Architect context reset",
    "Work on the listed tasks. Use lz-get-task for each full contract and lz-inspect-plan for dependencies.",
    ...tasks,
  ].join("\n")
}

function ownedBriefs(store: RunnerStore, owned: OutboxRow[], compacted: boolean) {
  const includedAcceptanceAttempts = new Set<string>()
  for (const row of owned) {
    const { status, attemptID, fallow, scope } = JSON.parse(row.payload)
    if (status === "task-accepted" && typeof attemptID === "string" && (fallow || scope))
      includedAcceptanceAttempts.add(attemptID)
  }
  const resets: string[] = []
  const handoffs: string[] = []
  for (const [planID, group] of Map.groupBy(owned, (row) => row.plan_id)) {
    const byNotice = group.map(outcomeTaskIDs)
    const taskIDs = [...new Set(byNotice.flat())]
    if (compacted && byNotice.some((ids) => !ids.length))
      resets.push(`Resume plan ${planID}. Read its current state with lz-inspect-plan.`)
    if (!taskIDs.length) continue
    if (compacted) resets.push(freshArchitectContext(store, planID, taskIDs))
    handoffs.push(
      taskHandoffBrief(store, planID, taskIDs, { includedAcceptanceAttempts, omitReview: true }),
    )
  }
  return { resets, handoffs }
}

/** Project one authorized summary into the wake, context reset and delivery receipt. */
export function buildOutcomeNotice(
  store: RunnerStore,
  candidates: OutboxRow[],
  sessionID: string,
  pendingDecisions: ReadonlyMap<string, IntegrationReviewRecord>,
  guidance: Delivery,
  compacted: boolean,
) {
  const summary: OutboxRow[] = []
  const owned: OutboxRow[] = []
  const decisions = new Map<string, IntegrationReviewRecord>()
  for (const row of candidates) {
    const plan = store.plan(row.plan_id)
    if (!plan) continue
    let notice = row
    if (isReviewDecisionRow(row)) {
      const review = pendingDecisions.get(row.id) ?? boundReviewDecision(store, row, sessionID)
      if (!review) continue
      notice = reviewDecisionNotice(row, review)
      decisions.set(review.id, review)
    } else if (plan.owner !== sessionID && !isRecoveryBundleRow(row)) continue
    summary.push(notice)
    if (plan.owner === sessionID) owned.push(notice)
  }
  const { resets, handoffs } = ownedBriefs(store, owned, compacted)
  return {
    outboxIDs: summary.map((row) => row.id),
    text: [
      ...resets,
      coalescedOutcomeText(
        summary.map((row) => ({ planID: row.plan_id, payload: row.payload })),
        store.repository.projectCode(),
        guidance,
      ),
      ...handoffs,
      ...[...decisions.values()].map(reviewDecisionBrief),
    ].join("\n\n"),
  }
}
