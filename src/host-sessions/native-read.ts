import { Session } from "@opencode/schema/session"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"

const sessionNotFound = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  (error._tag === "Session.NotFoundError" || error._tag === "SessionNotFoundError")

/** Read one native session with a typed not-found result shared by host adapters. */
export function nativeSessionRead(ctx: Pick<Plugin.Context, "session">, sessionID: string) {
  return Effect.runPromise(
    ctx.session.get({ sessionID: Session.ID.make(sessionID) }).pipe(
      Effect.map((value) => ({ found: true as const, value })),
      Effect.catch((error) =>
        sessionNotFound(error) ? Effect.succeed({ found: false as const }) : Effect.fail(error),
      ),
    ),
  )
}
