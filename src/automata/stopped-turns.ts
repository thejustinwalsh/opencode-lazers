import type { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import type { TaskRepository } from "../storage.ts"
import { millis, producerOf, takenOver } from "./host.ts"
import { delegatedSessions } from "./ownership.ts"
import { AutomataStore, stopPoint } from "./store.ts"

/**
 * Whether a session's next model request continues a stopped run. A restart's sweep resumes a turn
 * from the execution claim its process left, before any LAZERS pass; nothing in memory can say so.
 */
export async function continuesStoppedRun(
  ctx: Pick<Plugin.Context, "session">,
  repository: Pick<TaskRepository, "read" | "atomic" | "projectDirectory">,
  sessionID: string,
): Promise<boolean> {
  const store = new AutomataStore(repository)
  const delegated = delegatedSessions(repository)
  const read = (id: string) =>
    Effect.runPromise(ctx.session.get({ sessionID: Session.ID.make(id) }))
  const conversation = async (id: string) =>
    [
      ...(await Effect.runPromise(ctx.session.context({ sessionID: Session.ID.make(id) }))),
    ].reverse()
  // The run this session is, or is a native subagent of.
  const chain: string[] = []
  let run = store.stoppedRun(sessionID)
  for (let id: string | undefined = sessionID; !run && id && !chain.includes(id);) {
    if (delegated([id]).size) return false
    chain.push(id)
    id = (await read(id)).parentID
    run = id === undefined ? undefined : store.stoppedRun(id)
  }
  if (!run) return false
  const stop = stopPoint(run)
  const messages = await conversation(sessionID)
  // Compacted since: input from after the stop can be in the summary.
  if (messages.some((m) => m.type === "compaction" && millis(m.time.created) >= stop.since))
    return false
  const child = sessionID !== run.session_id
  // The stop's inputs are the run session's: a subagent's prompt is not among them.
  const own = child ? { messageID: "", since: stop.since } : stop
  if (takenOver(messages, own, delegated) !== undefined) return false
  if (child) {
    const later = takenOver(await conversation(run.session_id), stop, delegated)
    if (later !== undefined && millis((await read(sessionID)).time.created) >= later) return false
  }
  if (run.state === "stopping") return true
  // Once cancelled, only what the host itself starts for that work: a resumed turn or a late result.
  const newest = messages.find(
    (m) => ["user", "skill", "synthetic"].includes(m.type) && m.metadata?.instruction === undefined,
  )
  return newest !== undefined && producerOf(newest, delegated) === "host"
}

/**
 * End a stopped run's resumed turn before its model request. OpenCode awaits plugins before a turn's
 * first step, so this holds however late LAZERS loads after a restart.
 */
export function registerStoppedTurns(
  ctx: Pick<Plugin.Context, "session">,
  repository: Pick<TaskRepository, "read" | "atomic" | "projectDirectory">,
) {
  return ctx.session.hook("context", (request) =>
    Effect.tryPromise(() => continuesStoppedRun(ctx, repository, String(request.sessionID))).pipe(
      Effect.catch((error) =>
        Effect.logWarning("LAZERS could not tell whether a turn was stopped", {
          sessionID: request.sessionID,
          error: String(error),
        }).pipe(Effect.as(false)),
      ),
      Effect.flatMap((stopped) =>
        stopped
          ? ctx.session.interrupt({ sessionID: request.sessionID })
          : Effect.succeed(undefined),
      ),
      // The interrupt ends this turn's fiber; until it lands, nothing is sent.
      Effect.flatMap((ended) => (ended?.interrupted ? Effect.never : Effect.void)),
      Effect.catch(() => Effect.void),
    ),
  )
}
