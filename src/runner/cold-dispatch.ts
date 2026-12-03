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
): Promise<"send" | "compacted" | "wait"> {
  if (!host.requestCompaction || !host.message) return "send"
  let reset = latestReset(store, sessionID)
  const previous =
    reset?.input_id === inputID ? await host.message(sessionID, reset.compact_id) : undefined
  if (previous?.compaction === "completed") return "compacted"
  if (previous?.compaction === "running") return "wait"
  if (!retained && reset?.input_id !== inputID) return "send"
  const session = await host.session(sessionID)
  if (!session || session.archived || session.id !== sessionID || !session.model) return "send"
  // An admitted control can still be queued and absent from the transcript on restart.
  if (reset?.input_id === inputID && !previous && (session.pendingInput || session.busy))
    return "wait"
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
  if (control?.compaction === "failed") {
    // Leave the routed input owed. A subsequent tick can admit a new control.
    store.atomic((db) =>
      db
        .query(
          "DELETE FROM runner_dispatch_resets WHERE project_directory=? AND session_id=? AND compact_id=?",
        )
        .run(store.repository.projectDirectory, sessionID, reset.compact_id),
    )
    return "wait"
  }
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
        const control = await host.message(event.sessionID, reset.compact_id)
        if (control?.compaction === "running") event.result = { summary: "" }
      }),
    )
    yield* ctx.session.hook("context", (event) =>
      Effect.promise(async () => {
        const reset = latestReset(store, event.sessionID)
        if (!reset) return
        const boundary = event.messages.findIndex((message) => message.id === reset.input_id)
        if (
          boundary > 0 &&
          (await host.message?.(event.sessionID, reset.compact_id))?.compaction === "completed"
        )
          event.messages.splice(0, boundary)
      }),
    )
  })
}
