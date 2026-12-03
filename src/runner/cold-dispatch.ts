import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import type { RunnerStore } from "./store.ts"
import { managedCacheObservation } from "./dispatch-cache.ts"
import type { HostSession, RunnerHost } from "./host.ts"
import { messageID } from "./runtime-helpers.ts"

type Reset = { input_id: string; compact_id: string }

function latestReset(store: RunnerStore, sessionID: string) {
  return store.read((db) =>
    db
      .query<Reset, [string, string]>(
        "SELECT input_id, compact_id FROM runner_dispatch_resets WHERE project_directory=? AND session_id=?",
      )
      .get(store.repository.projectDirectory, sessionID),
  )
}

/** Admission is keyed by the actual native input ID. Scheduler retries observe the same operation. */
export async function prepareColdDispatch(
  store: RunnerStore,
  host: RunnerHost,
  sessionID: string,
  inputID: string,
  retained: ((session: HostSession) => boolean) | undefined,
  now = Date.now,
): Promise<"send" | "compacted" | "wait" | "failed"> {
  if (!host.requestCompaction || !host.message) return "send"
  let reset = latestReset(store, sessionID)
  if (!reset && !retained) return "send"
  const previous = reset && (await host.message(sessionID, reset.compact_id))
  if (previous?.compaction === "running") return "wait"
  if (previous?.compaction === "completed" && reset?.input_id === inputID) return "compacted"
  const session = await host.session(sessionID)
  if (!session || session.archived || session.id !== sessionID || !session.model) return "send"
  // A native control can still be queued and absent from the transcript on restart.
  if (reset && !previous && (session.pendingInput || session.busy)) return "wait"
  if (reset && previous?.compaction === "completed" && reset.input_id !== inputID) {
    const prior = store.outboxRowByMessage(sessionID, reset.input_id)
    if (prior?.state !== "delivered" && !(await host.message(sessionID, reset.input_id))) {
      // A new carrier can supersede the input while its reset is running. Deliver the brief once.
      if (session.pendingInput || session.busy) return "wait"
      const { compact_id, input_id } = reset
      const moved = store.atomic(
        (db) =>
          db
            .query(
              "UPDATE runner_dispatch_resets SET input_id=? WHERE project_directory=? AND session_id=? AND compact_id=? AND input_id=?",
            )
            .run(inputID, store.repository.projectDirectory, sessionID, compact_id, input_id)
            .changes,
      )
      return moved ? "compacted" : "wait"
    }
  }
  if (!retained) return "send"
  const model = session.model
  const eligible = () => {
    if (!retained(session)) return false
    const cache = managedCacheObservation(store, sessionID, model)
    return (
      !!cache &&
      session.createdAt !== undefined &&
      cache.started_at >= session.createdAt &&
      now() >= Math.max(cache.expires_at, (session.activityAt ?? cache.started_at) + cache.ttl_ms)
    )
  }
  if (!eligible()) return "send"
  if (
    session.busy ||
    session.pendingInput ||
    session.pendingPermissions ||
    session.pendingForms ||
    session.observationUnstable
  )
    return "wait"
  if (previous?.compaction === "failed" && reset?.input_id === inputID) return "failed"
  if (reset?.input_id !== inputID) {
    reset = store.atomic((db) =>
      db
        .query<Reset, [string, string, string, string, string | null]>(
          `INSERT INTO runner_dispatch_resets
      (project_directory,session_id,input_id,compact_id) VALUES(?,?,?,?)
      ON CONFLICT(project_directory,session_id) DO UPDATE SET input_id=excluded.input_id, compact_id=excluded.compact_id
      WHERE runner_dispatch_resets.compact_id IS ?
      RETURNING input_id,compact_id`,
        )
        .get(
          store.repository.projectDirectory,
          sessionID,
          inputID,
          messageID(),
          reset?.compact_id ?? null,
        ),
    )
    if (!reset) return "wait"
  }
  const control = await host.message(sessionID, reset.compact_id)
  if (control?.compaction === "completed") return "compacted"
  if (control?.compaction === "running") return "wait"
  if (control?.compaction === "failed") return "failed"
  if (control) throw new Error("Cold dispatch control ID belongs to a different native input")
  const controlID = reset.compact_id
  const stillEligible = () => eligible() && latestReset(store, sessionID)?.compact_id === controlID
  if (stillEligible()) await host.requestCompaction(sessionID, controlID, stillEligible)
  return "wait"
}

export function registerColdDispatch(ctx: Plugin.Context, store: RunnerStore, host: RunnerHost) {
  return Effect.gen(function* () {
    yield* ctx.session.hook("compaction", (event) =>
      Effect.promise(async () => {
        const reset = latestReset(store, event.sessionID)
        if (!reset || !host.message) return
        const control = await host.message(event.sessionID, reset.compact_id).catch((error) => {
          // An unresolved runtime reset must never silently buy a provider-generated summary.
          const owed =
            store.outboxRowByMessage(event.sessionID, reset.input_id)?.state === "pending" ||
            store.read((db) =>
              db
                .query(
                  "SELECT 1 FROM runner_task_bindings WHERE session_id=? AND message_id=? AND state='preparing' LIMIT 1",
                )
                .get(event.sessionID, reset.input_id),
            )
          if (owed) throw error
          return undefined
        })
        if (control?.compaction === "running")
          event.result = { summary: "", metadata: { keepID: reset.compact_id } }
      }),
    )
    yield* ctx.session.hook("context", (event) =>
      Effect.sync(() => {
        const reset = latestReset(store, event.sessionID)
        if (!reset) return
        // OpenCode projects retained history as a single checkpoint with the native control ID.
        // Later user and synthetic messages are independent inputs, even before our brief.
        const checkpoint = event.messages.findIndex((message) => message.id === reset.compact_id)
        if (checkpoint >= 0) event.messages.splice(checkpoint, 1)
      }),
    )
  })
}
