import type { CodeReviewThread } from "../../discussions/contract.ts"
import type { ReviewDiscussionsTransport } from "./transport.ts"
import { composerParts } from "../model/anchor.ts"
import type { ReviewAnchor } from "../model/anchor.ts"
import { discussWithArchitect } from "./draft-routing.ts"
import type { DiscussHost } from "./draft-routing.ts"

/** Prepare and attach only the server-issued quote and task-route note; never send the prompt. */
export async function prepareDiscussionDraft(input: {
  discussions: Pick<ReviewDiscussionsTransport, "prepareDraft">
  host: DiscussHost
  serverID: string
  thread: CodeReviewThread
  intent: "ask" | "request-fix"
  title: string
  origin: string
  signal: AbortSignal
}): Promise<string> {
  try {
    const draft = await input.discussions.prepareDraft(input.thread.id, input.intent, input.signal)
    if (draft.session.status === "unavailable")
      return draft.session.reason === "no-architect"
        ? "This task has no Architect conversation for a draft."
        : "The Architect conversation is unavailable; the discussion and its comments remain saved."
    const parts = composerParts({
      anchor: composerAnchor(input.thread, draft.quote),
      intent: input.intent === "ask" ? "ask" : "fix",
      reference: draft.reference.taskReference,
      title: input.title,
      origin: input.origin,
      href: draft.reference.href,
      id: crypto.randomUUID(),
    })
    const result = await discussWithArchitect(input.host, {
      server: input.serverID,
      architectSessionID: draft.session.sessionID,
      quote: { ...parts.quote, text: draft.quote },
      note: { ...parts.note, subject: draft.note },
    })
    if (result === "attached")
      return "Server-prepared draft attached to the Architect composer. Review and send it when ready."
    if (result === "no-architect") return "This task has no Architect conversation for a draft."
    return "The Architect composer was not changed; the durable discussion remains available."
  } catch (error) {
    return `Could not prepare discussion draft: ${error instanceof Error ? error.message : String(error)}`
  }
}

function composerAnchor(thread: CodeReviewThread, excerpt: string): ReviewAnchor {
  return {
    source: thread.anchor.source,
    baseRevision: null,
    headRevision: null,
    snapshotID: null,
    startLine: thread.anchor.range.startLine,
    endLine: thread.anchor.range.endLine,
    range: thread.anchor.range,
    excerpt,
    createdAt: thread.anchor.createdAt,
  }
}
