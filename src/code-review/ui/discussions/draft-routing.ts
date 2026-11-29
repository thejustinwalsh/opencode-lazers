import type { ComposerNote, ComposerQuote, SessionScreen } from "@opencode/plugin/gui"

/** The host operations discussion needs; the panel provides them from `ctx`. */
export type DiscussHost = {
  /** Exact routed server/session; session IDs are server-local. */
  currentSession(): { server: string; id: string } | undefined
  screen(): SessionScreen | undefined
  /** Opens and shows a session's tab. */
  openSession(session: { server: string; id: string }): void
  /** Resolves once the exact target is routed, or when `signal` aborts. */
  routed(session: { server: string; id: string }, signal: AbortSignal): Promise<void>
  signal: AbortSignal
}

export type DiscussResult = "attached" | "no-architect" | "cancelled"

/**
 * Puts a selection into the Architect's next prompt: the quoted code and a pinned review note,
 * attached beside whatever the draft already holds. Nothing is sent and the draft text is never
 * replaced. From a worker's screen, which has no composer, it opens the Architect conversation
 * first and attaches there once it is routed.
 */
/** Route to the native Architect and append review attachments without replacing composer state. */
export async function discussWithArchitect(
  host: DiscussHost,
  input: {
    server: string
    architectSessionID: string | null
    quote: ComposerQuote
    note: ComposerNote
  },
): Promise<DiscussResult> {
  const architect = input.architectSessionID
  if (!architect) return "no-architect"
  const target = { server: input.server, id: architect }
  if (!(await routeArchitect(host, target))) return "cancelled"
  const composer = host.screen()?.composer
  if (!composer) return "cancelled"
  attachReviewDraft(composer, input.note, input.quote)
  return "attached"
}

async function routeArchitect(host: DiscussHost, target: { server: string; id: string }) {
  if (sameSession(host.currentSession(), target)) return true
  host.openSession(target)
  await host.routed(target, host.signal)
  return !host.signal.aborted && sameSession(host.currentSession(), target)
}

function sameSession(
  current: { server: string; id: string } | undefined,
  target: { server: string; id: string },
) {
  return current?.server === target.server && current.id === target.id
}

function attachReviewDraft(
  composer: NonNullable<SessionScreen["composer"]>,
  note: ComposerNote,
  quote: ComposerQuote,
) {
  if (composer.quotable()) {
    composer.attach(note)
    composer.attach(quote)
    composer.focus(quote.commentID)
    return
  }
  // A shell-mode composer takes no quote; the note carries the quoted text so nothing is lost.
  composer.attach({
    ...note,
    subject: `${note.subject}\n\nSelected code:\n${quote.text
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n")}`,
  })
  composer.focus()
}
