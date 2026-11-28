import type { ReviewContext } from "../panel.tsx"
import { composerParts, reviewHref } from "../model/anchor.ts"
import type { DiscussIntent, ReviewAnchor, ReviewRequest } from "../model/anchor.ts"
import type { ReviewSession } from "../session.ts"
import { discussWithArchitect } from "../discuss.ts"
import { whenRouted } from "../routing.ts"
import type { DiscussHost, DiscussResult } from "../discuss.ts"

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

export async function discussReviewSelection(input: {
  host: DiscussHost
  anchor: ReviewAnchor | undefined
  session: Pick<ReviewSession, "comparison">
  projectID?: string
  request: ReviewRequest
  reference: string
  title: string
  origin: string
  server: string
  architectSessionID: string | null
  intent: DiscussIntent
  notify(message: string): void
}) {
  if (!input.anchor || !input.projectID) return
  const { anchor } = input
  const reference = input.reference || input.session.comparison.taskReference
  const href = reviewHref({
    projectID: input.projectID,
    reference,
    request: input.request,
    comparisonID: input.session.comparison.identity.comparisonID,
    path: anchor.source.path,
    side: anchor.source.side,
    startLine: anchor.startLine,
    endLine: anchor.endLine,
  })
  const parts = composerParts({
    anchor,
    intent: input.intent,
    reference,
    title: input.title,
    origin: input.origin,
    href,
    id: crypto.randomUUID(),
  })
  const result = await discussWithArchitect(input.host, {
    server: input.server,
    architectSessionID: input.architectSessionID,
    ...parts,
  })
  input.notify(discussionNotice(result))
}

function discussionNotice(result: DiscussResult) {
  switch (result) {
    case "no-architect":
      return "This task has no Architect conversation to discuss it in."
    case "cancelled":
      return "The Architect conversation did not open."
    case "attached":
      return ""
  }
}
