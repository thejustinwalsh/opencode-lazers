import type { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import type { TaskRepository } from "../../storage.ts"
import type { WorkerInstruction } from "../host.ts"

export const workerScopeKey = (attemptID: string) => `lazers-scope-${attemptID}`

/** A prefix alone is not ownership: require the exact recorded write and attempt binding. */
function recordedLegacy(
  repository: TaskRepository,
  input: WorkerInstruction,
  entry: { key: string; value: unknown },
): boolean {
  if (
    typeof entry.value !== "string" ||
    !entry.key.startsWith(`${workerScopeKey(input.attemptID)}-`)
  )
    return false
  return repository.read((db) => {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE name='runner_effects'").get()) return false
    return Boolean(
      db
        .query(
          `SELECT 1 FROM runner_effects WHERE attempt_id=? AND kind='scope-instruction'
        AND json_extract(payload,'$.attemptID')=? AND json_extract(payload,'$.sessionID')=?
        AND json_extract(payload,'$.projectID')=? AND json_extract(payload,'$.directory')=?
        AND json_extract(payload,'$.key')=? AND json_extract(payload,'$.text')=? LIMIT 1`,
        )
        .get(
          input.attemptID,
          input.attemptID,
          input.sessionID,
          input.projectID,
          input.directory,
          entry.key,
          entry.value as string,
        ),
    )
  })
}

/** Native entry delivery; the caller verifies the live session before any mutation. */
export async function deliverScopeEntry(
  session: Pick<Plugin.Context["session"], "instructions">,
  repository: TaskRepository,
  input: WorkerInstruction,
): Promise<void> {
  const sessionID = Session.ID.make(input.sessionID)
  const canonical = workerScopeKey(input.attemptID)
  const key =
    input.key === canonical || input.key.startsWith(`${canonical}-`) ? canonical : input.key
  const api = session.instructions.entry
  const entries = await Effect.runPromise(api.list({ sessionID }))
  const legacy = entries.filter((entry) => recordedLegacy(repository, input, entry))
  if (!entries.some((entry) => entry.key === key && entry.value === input.text))
    await Effect.runPromise(api.put({ sessionID, key, value: input.text }))
  for (const entry of legacy)
    if (
      (await Effect.runPromise(api.list({ sessionID }))).some(
        (current) => current.key === entry.key && current.value === entry.value,
      )
    )
      await Effect.runPromise(api.remove({ sessionID, key: entry.key }))
  const confirmed = await Effect.runPromise(api.list({ sessionID }))
  if (
    !confirmed.some((entry) => entry.key === key && entry.value === input.text) ||
    legacy.some((old) =>
      confirmed.some((entry) => entry.key === old.key && entry.value === old.value),
    )
  )
    throw new Error("Scope instruction update has no native readback")
}
