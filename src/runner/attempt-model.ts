import { ModelPolicy } from "./schema.ts"
import { fingerprint } from "../identity.ts"
import { sameModelSnapshot } from "./model-route.ts"
import { DispatchRouteDecisionSchema } from "../models/dispatch-resolution.ts"
import type { AttemptRow, PlanRow, RunnerStore } from "./store.ts"

type AttemptRouteBinding = Pick<
  AttemptRow,
  "id" | "plan_id" | "session_id" | "workspace" | "policy"
>

/** Immutable admission policy plus the latest explicitly committed, same-session route change. */
function attemptModelChange(store: RunnerStore, attempt: AttemptRouteBinding) {
  const row = store.read((db) =>
    db
      .query<{ payload: string }, [string, string]>(
        "SELECT payload FROM runner_effects WHERE plan_id=? AND attempt_id=? AND kind='model-switch' AND state='completed' ORDER BY rowid DESC LIMIT 1",
      )
      .get(attempt.plan_id, attempt.id),
  )
  if (!row) return undefined
  const changed = JSON.parse(row.payload) as {
    owner: { kind: string; id: string }
    sessionID: string
    directory: string
    to: unknown
    evidence: { policy: string; repair?: { operationID: string; route: unknown } }
  }
  if (
    changed.owner.kind !== "attempt" ||
    changed.owner.id !== attempt.id ||
    changed.sessionID !== attempt.session_id ||
    changed.directory !== attempt.workspace ||
    changed.evidence.policy !== fingerprint(attempt.policy)
  )
    throw new Error("Committed model change does not match the immutable retained attempt")
  return changed
}

export function changedAttemptModel(
  store: RunnerStore,
  attempt: AttemptRouteBinding,
): ModelPolicy | undefined {
  const change = attemptModelChange(store, attempt)
  return change ? ModelPolicy.parse(change.to) : undefined
}

/** A repair's original route stays in history; only its explicitly bound change overrides it. */
export function retainedRepairModel(
  store: RunnerStore,
  attempt: AttemptRow,
  operationID: string,
  original: unknown,
) {
  const change = attemptModelChange(store, attempt)
  const repair = change?.evidence.repair
  if (
    !change ||
    repair?.operationID !== operationID ||
    !sameModelSnapshot(ModelPolicy.parse(repair.route), ModelPolicy.parse(original))
  )
    return original
  return ModelPolicy.parse(change.to)
}

export function attemptModel(store: RunnerStore, attempt: AttemptRouteBinding): ModelPolicy {
  return changedAttemptModel(store, attempt) ?? ModelPolicy.parse(JSON.parse(attempt.policy).model)
}

/** Admission mappings and explicit changes belong to the attempt, not today's plan default. */
export function retainedContinuationRoute(
  store: RunnerStore,
  plan: PlanRow,
  attempt: AttemptRow | undefined,
): {
  plan: PlanRow
  model?: ModelPolicy
} {
  if (!attempt) return { plan }
  const changed = changedAttemptModel(store, attempt)
  if (changed) return { plan: { ...plan, model: JSON.stringify(changed) }, model: changed }
  try {
    const policy = JSON.parse(attempt.policy) as { model?: unknown; routeDecision?: unknown }
    const route = ModelPolicy.safeParse(policy.model)
    const decision = DispatchRouteDecisionSchema.safeParse(policy.routeDecision)
    if (
      route.success &&
      ((decision.success &&
        decision.data.status === "resolved" &&
        sameModelSnapshot(decision.data.route, route.data)) ||
        store.latestTransition(plan.id, null, "PLAN_MODEL_CHANGED"))
    )
      return { plan: { ...plan, model: JSON.stringify(route.data) }, model: route.data }
  } catch {
    // Malformed admission snapshots still fail closed against the unchanged plan route.
  }
  return { plan }
}
