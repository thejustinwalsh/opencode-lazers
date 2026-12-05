import { prerequisitePlanAction } from "../../runner/prerequisite-proof.ts"
import {
  type AttemptOrder,
  schedulingConflict,
  unsentAttemptYields,
} from "../../runner/scheduling-selection.ts"
import type { DispatchPause } from "../../runner/schema.ts"

export type PlanWait = {
  planID: string
  title: string | null
  state: string | null
  version: number | null
  reason: string | null
}

export type Reservation = {
  planID?: string
  taskID: string
  attemptID?: string
  /** The attempt's start, its place in admission order. */
  startedAt?: number
  priority?: number
  /** Preparing with no admitted prompt for its current message: it yields to earlier attempts. */
  unsent?: boolean
  shared: boolean
  scopes: readonly string[]
  workspaceKey?: string
  prTargetID?: string
}

export type StatusFacts = {
  node: { state: string; reason: string | null }
  plan: { state: string; reason: string | null; workspaceKey?: string }
  /** A pending or held descendant adoption of this task. */
  adoption: { id: string; holdReason: string | null } | null
  /** Runtime has entered checks for an adoption or retained verification of this task. */
  verificationActive?: boolean
  /** Same-plan prerequisites not yet accepted and integrated. */
  waitingOn: readonly string[]
  /** Prerequisite plans not yet integrated, whole. */
  waits: readonly PlanWait[]
  /** The pause holding the plan, project or global; consulted for queued or ready nodes. */
  pause: DispatchPause | undefined
  /** `undefined` when the plan body does not parse: reservations are then not consulted. */
  planMode: "shared" | "isolated" | undefined
  workspaceKey?: string
  prTargetID?: string
  scope: readonly string[]
  reservations: readonly Reservation[]
  /** The candidate task's active attempt, if it is retaining a live reservation. */
  ownAttempt?: AttemptOrder
  reference(taskID: string): string
}

export type EffectiveStatus = {
  status: string
  reason: string | null
  /** Task ids of the reservations holding the task back; empty unless they decided the status. */
  blockers: string[]
  dispatchPause: DispatchPause | undefined
}

function reservationBlocksTask(facts: StatusFacts, entry: Reservation): boolean {
  const own = facts.ownAttempt
  if (own && entry.attemptID === own.attemptID) return false
  // The runtime admits the earlier of two queued attempts first (`Dispatch.preparationAllowed`).
  if (
    own &&
    entry.unsent &&
    entry.attemptID !== undefined &&
    entry.startedAt !== undefined &&
    unsentAttemptYields(
      { attemptID: entry.attemptID, startedAt: entry.startedAt, priority: entry.priority },
      own,
    )
  )
    return false
  return schedulingConflict(
    {
      shared: facts.planMode === "shared",
      scopes: [...facts.scope],
      workspaceKey: facts.workspaceKey ?? facts.plan.workspaceKey,
      prTargetID: facts.prTargetID,
    },
    { ...entry, scopes: [...entry.scopes] },
  )
}

/**
 * What the list and the detail show for a task: what `RunnerStore.execution` then the deleted
 * `TaskReads.effectiveExecution` showed, as a function of stored facts. A plan body that fails to parse is no
 * longer reported as "prerequisite plan facts are incomplete": prerequisites are stored whole.
 */
export function effectiveStatus(facts: StatusFacts): EffectiveStatus {
  const { node, plan, adoption } = facts
  const open = node.state === "queued" || node.state === "ready"
  const state = adoption || (plan.state === "blocked" && open) ? "blocked" : node.state
  const reason =
    adoption?.holdReason ??
    (adoption ? `Descendant adoption ${adoption.id} is pending` : null) ??
    node.reason ??
    (plan.state === "blocked" ? plan.reason : null)
  const dispatchPause = open ? facts.pause : undefined
  const result = (status: string, why: string | null, blockers: string[] = []) => ({
    status,
    reason: why,
    blockers,
    dispatchPause,
  })
  if (plan.state === "cancelled") return result("cancelled", reason ?? plan.reason)
  if (node.state !== "cancelled" && facts.verificationActive)
    return { ...result("verifying", null), dispatchPause: undefined }
  if (node.state === "verifying" && plan.state === "blocked") return result("blocked", reason)
  if (
    plan.state !== "running" ||
    dispatchPause ||
    facts.waitingOn.length ||
    (state !== "queued" && state !== "ready")
  )
    return result(state, reason)
  if (facts.waits.length) {
    const details = facts.waits
      .slice(0, 4)
      .map(
        (required) =>
          `${required.title ?? "Prerequisite plan"} [${required.planID}] is ${required.state ?? "unavailable"}${required.reason ? `: ${required.reason}` : ""}`,
      )
      .join("; ")
    const more = facts.waits.length > 4 ? `; ${facts.waits.length - 4} more` : ""
    const actions = [
      ...new Set(facts.waits.map((required) => prerequisitePlanAction(required.state ?? ""))),
    ].join(" ")
    return result("blocked", `Waiting for prerequisite integration: ${details}${more}. ${actions}`)
  }
  if (!facts.planMode) return result(state, reason)
  const conflicts = facts.reservations.filter((entry) => reservationBlocksTask(facts, entry))
  if (!conflicts.length) return result(state, reason)
  const blockers = [...new Set(conflicts.map((entry) => entry.taskID))]
  const resource =
    facts.prTargetID && conflicts.every((entry) => entry.prTargetID === facts.prTargetID)
      ? "PR target"
      : "checkout or write scope"
  return result(
    "blocked",
    `Waiting for ${resource}: ${blockers.map((id) => facts.reference(id)).join(", ")}`,
    blockers,
  )
}

/** A digest of the active reservations in priority order; equal digests mean equal blockers and reasons. */
export function reservationFingerprint(set: readonly Reservation[]): string {
  return JSON.stringify(
    set.map(
      (entry) =>
        // The `[task, shared, scopes]` prefix is the stored layout readers parse; home facts follow.
        [
          entry.taskID,
          entry.shared,
          [...entry.scopes].sort(),
          entry.planID ?? null,
          entry.attemptID ?? null,
          entry.workspaceKey ?? null,
          entry.prTargetID ?? null,
          entry.unsent ?? null,
          entry.priority ?? null,
          entry.startedAt ?? null,
        ] as const,
    ),
  )
}
