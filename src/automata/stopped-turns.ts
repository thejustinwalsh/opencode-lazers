import type { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { type HostMessageClient } from "../core/host-messages.ts"
import type { TaskRepository } from "../storage.ts"
import { stoppedSessionOwned } from "./host.ts"
import { delegatedSessions } from "./ownership.ts"
import { AutomataStore, stopPoint } from "./store.ts"

/** The current native input binding survives compaction and does not depend on a model summary. */
export async function continuesStoppedRun(
  ctx: Pick<Plugin.Context, "session">,
  repository: Pick<TaskRepository, "read" | "atomic" | "projectDirectory">,
  sessionID: string,
  messages: HostMessageClient,
): Promise<boolean> {
  const store = new AutomataStore(repository)
  const delegated = delegatedSessions(repository)
  const read = (id: string) =>
    Effect.runPromise(ctx.session.get({ sessionID: Session.ID.make(id) }))
  const chain: string[] = []
  let run = store.stoppedRun(sessionID)
  for (let id: string | undefined = sessionID; !run && id && !chain.includes(id);) {
    if (delegated([id]).size) return false
    chain.push(id)
    id = (await read(id)).parentID
    run = id === undefined ? undefined : store.stoppedRun(id)
  }
  if (!run) return false
  return stoppedSessionOwned(
    run.session_id,
    sessionID,
    stopPoint(run),
    messages,
    read,
    delegated,
    run.state === "cancelled",
  )
}

/** End a stopped run's selected request before native sends its first model step. */
export function registerStoppedTurns(
  ctx: Pick<Plugin.Context, "session">,
  repository: Pick<TaskRepository, "read" | "atomic" | "projectDirectory">,
  messages: HostMessageClient,
) {
  return ctx.session.hook("context", (request) =>
    Effect.tryPromise(() =>
      continuesStoppedRun(ctx, repository, String(request.sessionID), messages),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("LAZERS could not tell whether a turn was stopped", {
          sessionID: request.sessionID,
          error: String(error),
        }).pipe(Effect.as(false)),
      ),
      Effect.flatMap((stopped) =>
        stopped
          ? ctx.session
              .interrupt({ sessionID: request.sessionID })
              .pipe(
                Effect.flatMap((ended) =>
                  ended.interrupted
                    ? Effect.never
                    : Effect.die(new Error("Native stop did not interrupt its owned request")),
                ),
              )
          : Effect.void,
      ),
      Effect.orDie,
    ),
  )
}
