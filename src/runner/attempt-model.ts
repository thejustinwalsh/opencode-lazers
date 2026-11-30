import { ModelPolicy } from "./schema.ts"
import { fingerprint } from "../identity.ts"
import type { AttemptRow, RunnerStore } from "./store.ts"

/** Immutable admission policy plus the latest explicitly committed, same-session route change. */
export function changedAttemptModel(
  store: RunnerStore,
  attempt: AttemptRow,
): ModelPolicy | undefined {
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
    evidence: { policy: string }
  }
  if (
    changed.owner.kind !== "attempt" ||
    changed.owner.id !== attempt.id ||
    changed.sessionID !== attempt.session_id ||
    changed.directory !== attempt.workspace ||
    changed.evidence.policy !== fingerprint(attempt.policy)
  )
    throw new Error("Committed model change does not match the immutable retained attempt")
  return ModelPolicy.parse(changed.to)
}

export function attemptModel(store: RunnerStore, attempt: AttemptRow): ModelPolicy {
  return changedAttemptModel(store, attempt) ?? ModelPolicy.parse(JSON.parse(attempt.policy).model)
}
