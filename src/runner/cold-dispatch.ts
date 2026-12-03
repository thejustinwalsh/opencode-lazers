import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import type { RunnerStore } from "./store.ts"
import type { RunnerHost } from "./host.ts"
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

export function hasColdDispatch(store: RunnerStore, sessionID: string, inputID: string) {
  return latestReset(store, sessionID)?.input_id === inputID
}

/** Admission is keyed by the actual native input ID. Scheduler retries observe the same operation. */
export async function prepareColdDispatch(
  store: RunnerStore,
  host: RunnerHost,
  sessionID: string,
  inputID: string,
  cold: boolean,
) {
  if (!host.requestCompaction || !host.message) return true
  let reset = latestReset(store, sessionID)
  if (reset?.input_id !== inputID) {
    if (!cold) return true
    const session = await host.session(sessionID)
    if (
      !session ||
      session.busy ||
      session.pendingInput ||
      session.pendingPermissions ||
      session.pendingForms ||
      session.observationUnstable
    )
      return false
    reset = store.atomic((db) =>
      db
        .query<Reset, [string, string, string, string]>(
          `INSERT INTO runner_dispatch_resets
      (project_directory,session_id,input_id,compact_id) VALUES(?,?,?,?)
      ON CONFLICT(project_directory,session_id) DO UPDATE SET input_id=excluded.input_id,
      compact_id=CASE WHEN input_id=excluded.input_id THEN compact_id ELSE excluded.compact_id END
      RETURNING input_id,compact_id`,
        )
        .get(store.repository.projectDirectory, sessionID, inputID, messageID())!,
    )
  }
  const control = await host.message(sessionID, reset.compact_id)
  if (control?.compaction === "completed") return true
  if (control?.compaction === "running") return false
  if (control?.compaction === "failed") {
    // Leave the routed input owed. A subsequent tick can admit a new control.
    store.atomic((db) =>
      db
        .query(
          "DELETE FROM runner_dispatch_resets WHERE project_directory=? AND session_id=? AND compact_id=?",
        )
        .run(store.repository.projectDirectory, sessionID, reset.compact_id),
    )
    return false
  }
  if (control) throw new Error("Cold dispatch control ID belongs to a different native input")
  await host.requestCompaction(sessionID, reset.compact_id)
  return false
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
      Effect.sync(() => {
        const reset = latestReset(store, event.sessionID)
        if (!reset) return
        const boundary = event.messages.findIndex((message) => message.id === reset.input_id)
        if (boundary > 0) event.messages.splice(0, boundary)
      }),
    )
  })
}
