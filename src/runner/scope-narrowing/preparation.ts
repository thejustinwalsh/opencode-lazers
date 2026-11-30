import type { RuntimeCore } from "../runtime-core.ts"
import type { RuntimeJournal } from "../runtime-journal.ts"
import type { AttemptRow, EffectRow } from "../store.ts"
import type { WorkerInstruction } from "../host.ts"
import { currentScopeInstruction } from "./instruction.ts"
import { workerScopeKey } from "./native-entry.ts"

/** Initial scope uses the existing scope effect owner, including lost replies and restart recovery. */
export async function prepareScopeInstruction(
  core: RuntimeCore,
  attempt: AttemptRow,
  fence: number,
  journal: Pick<RuntimeJournal, "effect" | "receipt" | "uncertain">,
): Promise<boolean> {
  const latest = () =>
    core.store.read((db) =>
      db
        .query<Pick<EffectRow, "id" | "state" | "receipt">, [string, string]>(
          `SELECT id,state,receipt FROM runner_effects WHERE plan_id=? AND attempt_id=? AND kind='scope-instruction'
       ORDER BY rowid DESC LIMIT 1`,
        )
        .get(attempt.plan_id, attempt.id),
    )
  const previous = latest()
  const confirmed = (receipt: string | null) =>
    JSON.parse(receipt ?? "{}").nativeEntryConfirmed === true
  if (
    !previous ||
    previous.state === "failed" ||
    (previous.state === "completed" && !confirmed(previous.receipt))
  ) {
    const update: WorkerInstruction = {
      sessionID: attempt.session_id,
      attemptID: attempt.id,
      projectID: core.projectID,
      directory: attempt.workspace,
      key: workerScopeKey(attempt.id),
      text: currentScopeInstruction(
        attempt.task_id,
        attempt.id,
        core.store.effectiveScope(attempt.task_id),
      ),
    }
    const effect = journal.effect(
      attempt.plan_id,
      attempt.task_id,
      attempt.id,
      "scope-instruction",
      { ...update, ...(previous ? { renewedAfter: previous.id } : {}) },
      fence,
    )
    try {
      await core.host.updateInstruction(update)
      journal.receipt(
        effect,
        {
          sessionID: update.sessionID,
          key: update.key,
          nativeEntryConfirmed: true,
          modelConsumption: "unknown",
        },
        fence,
      )
    } catch (error) {
      journal.uncertain(effect, error, fence)
      return false
    }
  }
  const current = latest()!
  return current.state === "completed" && confirmed(current.receipt)
}
