import type { ReviewContext } from "../panel.tsx"
import { whenRouted } from "../routing.ts"
import type { DiscussHost } from "../discussions/draft-routing.ts"

export function reviewDiscussHost(ctx: ReviewContext): DiscussHost {
  return {
    currentSession: () => {
      const session = ctx.sessions.current()
      return session ? { server: session.server.id, id: session.id } : undefined
    },
    screen: () => ctx.screen.current(),
    openSession: (session) => ctx.tabs.open(session, { focus: true }),
    routed: (session, signal) =>
      whenRouted(
        () => {
          const currentSession = ctx.sessions.current()
          return currentSession
            ? { server: currentSession.server.id, id: currentSession.id }
            : undefined
        },
        session,
        signal,
      ),
    signal: ctx.signal,
  }
}
