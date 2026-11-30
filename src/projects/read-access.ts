import type { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { isAutomataCaller } from "../automata/callers.ts"

const isNotFound = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "SessionNotFoundError"

export const readSession = (ctx: Pick<Plugin.Context, "session">, sessionID: string) =>
  Effect.runPromise(
    ctx.session
      .get({ sessionID: Session.ID.make(sessionID) })
      .pipe(
        Effect.catch((error) => (isNotFound(error) ? Effect.succeed(null) : Effect.fail(error))),
      ),
  )

/**
 * Whether a session acts for this project: it is placed in it, or it or a session that started it is
 * a run's of one of its Automata, whose own folder is another OpenCode project.
 */
export async function actsForProject(
  read: (id: string) => Promise<{ parentID?: string | undefined } | null>,
  session: { id: string; projectID: string; parentID?: string | undefined },
  projectID: string,
): Promise<boolean> {
  if (session.projectID === projectID) return true
  const chain = [session.id]
  for (let parentID = session.parentID; parentID && !chain.includes(parentID);) {
    chain.push(parentID)
    parentID = (await read(parentID))?.parentID
  }
  return isAutomataCaller(projectID, chain)
}

/** The calling session, when it exists, acts for this OpenCode project and has an agent. */
export async function callerSession(
  ctx: Pick<Plugin.Context, "session">,
  sessionID: string,
  projectID: string,
) {
  const session = await readSession(ctx, sessionID)
  if (!session || session.id !== sessionID || !session.agent) return undefined
  if (!(await actsForProject((id) => readSession(ctx, id), session, projectID))) return undefined
  return { id: session.id, agent: session.agent }
}
