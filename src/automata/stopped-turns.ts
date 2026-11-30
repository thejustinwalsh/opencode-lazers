import type { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { HOST_MESSAGE_PAGE_SIZE, type HostMessageClient } from "../core/host-messages.ts"
import { hostPage } from "../core/host-page.ts"
import { isNativeInput } from "../runner/native-input.ts"
import type { TaskRepository } from "../storage.ts"
import { producerOf } from "./host.ts"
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
  chain.push(run.session_id)
  const stop = stopPoint(run)
  async function* history(id: string) {
    let cursor: string | undefined
    for (;;) {
      const page = await messages.message.list({
        sessionID: id,
        limit: HOST_MESSAGE_PAGE_SIZE,
        ...hostPage("desc", cursor),
      })
      yield* page.data
      const next = page.cursor.next
      if (!next) return
      if (next === cursor) throw new Error("Native stopped-turn cursor did not advance")
      cursor = next
    }
  }
  const isInput = (message: unknown) =>
    isNativeInput(message) || (message as { type?: string }).type === "skill"
  const initialInput = async (id: string) => {
    if (id === run.session_id) return run.message_id
    const page = await messages.message.list({
      sessionID: id,
      type: "user",
      order: "asc",
      limit: 1,
    })
    return page.data[0]?.id
  }
  /** The first assigned child prompt is the run's even if native takes it after Stop. */
  const ownsInput = async (id: string, own: string, from?: string) => {
    let reached = from === undefined
    for await (const message of history(id)) {
      if (!reached) {
        if (message.id !== from) continue
        reached = true
      }
      if (message.id === own) return true
      if (!isInput(message)) continue
      const producer = producerOf(message, delegated)
      if (producer === "unnamed" && run.state === "cancelled") return false
      if (producer !== "person" && producer !== "authority") continue
      // These exact inputs were already part of the run when Stop was recorded.
      return id === run.session_id && stop.before?.includes(message.id) === true
    }
    return false
  }
  const own = await initialInput(sessionID)
  if (!own || !(await ownsInput(sessionID, own))) return false
  // A later person's turn can start new native helpers. Native tool progress binds each helper
  // to its parent assistant, whose preceding input identifies that authority in retained order.
  for (let index = 0; index + 1 < chain.length; index++) {
    const child = chain[index]!
    const parent = chain[index + 1]!
    let assigned = false
    for await (const message of history(parent)) {
      if (message.type === "assistant") {
        assigned ||= message.content.some(
          (part) =>
            part.type === "tool" &&
            part.name === "subagent" &&
            part.state.status !== "streaming" &&
            part.state.metadata?.sessionID === child,
        )
      }
      if (assigned && isInput(message)) {
        const parentOwn = await initialInput(parent)
        if (!parentOwn || !(await ownsInput(parent, parentOwn, message.id))) return false
        break
      }
    }
  }
  // Settlement does not change who owns the original input selected before the stop completed.
  return true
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
