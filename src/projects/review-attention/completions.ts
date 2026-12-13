import type { ReviewAttentionView } from "../contract.ts"
import type { ReviewAttentionCandidate } from "./candidates.ts"

/** One review attention action; completions reuse the same shape. */
export type CompletionAction = Extract<ReviewAttentionView, { ok: true }>["actions"][number]
/** The cursor-paged completions window the projects RPC returns. */
export type AutoMergeCompletionPage = Extract<
  ReviewAttentionView,
  { ok: true }
>["autoMergeCompletions"]

/** A durable completion cursor row: one per polled project. */
export type CompletionCursorRow = { key: string; sequence: number }

/** Durable per-project completion cursor state, stored by the plugin and reloaded on restart. */
export type CompletionCursorStore = {
  read(key: string): number
  write(key: string, sequence: number): void
}

/** The stable per-project cursor key of a polled candidate; matches the poller's project dedupe. */
export function completionCursorKey(candidate: { server: string; project: string }): string {
  return JSON.stringify([candidate.server, candidate.project])
}

/**
 * Advances a durable completion cursor across the contiguous prefix of completions already
 * delivered (seen) and returns the undelivered completions as actions for the poller. The cursor
 * never passes an undelivered completion, so a restart re-delivers exactly the ones that never
 * landed and never re-delivers one that did.
 */
export function prepareCompletions(
  page: AutoMergeCompletionPage,
  currentCursor: number,
  isSeen: (id: string) => boolean,
): { cursor: number; actions: CompletionAction[] } {
  let cursor = currentCursor
  let prefixOpen = true
  const actions: CompletionAction[] = []
  for (const item of page.items) {
    const seen = isSeen(item.action.id)
    if (prefixOpen && seen) {
      if (item.sequence > cursor) cursor = item.sequence
      continue
    }
    // The first undelivered completion ends the cursor prefix; later ones are still returned.
    prefixOpen = false
    if (!seen) actions.push(item.action)
  }
  // Nothing to deliver (every completion seen, or the window only held malformed rows): the whole
  // window is settled, so the cursor may advance to its end and skip trailing malformed rows.
  if (actions.length === 0 && page.nextCursor !== null && page.nextCursor > cursor)
    cursor = page.nextCursor
  return { cursor, actions }
}

/**
 * One poll's review-attention actions for a candidate: the live readiness actions plus the
 * durable auto-merge completions after this project's cursor. Completions carry stable ledger
 * action IDs, so the poller's durable seen set keeps delivery exactly-once across polls and
 * restarts; the cursor only advances past completions whose delivery is already confirmed.
 */
export async function queryReviewAttention(options: {
  candidate: ReviewAttentionCandidate
  fetchReviewAttention(input: {
    sessionID: string
    completionCursor: number
  }): Promise<ReviewAttentionView>
  store: CompletionCursorStore
  isSeen: (id: string) => boolean
}): Promise<CompletionAction[]> {
  const view = await options.fetchReviewAttention({
    sessionID: options.candidate.sessionID,
    completionCursor: options.store.read(completionCursorKey(options.candidate)),
  })
  if (!view.ok) return []
  return [
    ...view.actions,
    ...prepareAndCommitCompletions({
      page: view.autoMergeCompletions,
      candidate: options.candidate,
      store: options.store,
      isSeen: options.isSeen,
    }),
  ]
}

function prepareAndCommitCompletions(options: {
  page: AutoMergeCompletionPage
  candidate: ReviewAttentionCandidate
  store: CompletionCursorStore
  isSeen: (id: string) => boolean
}): CompletionAction[] {
  const key = completionCursorKey(options.candidate)
  const current = options.store.read(key)
  const { cursor, actions } = prepareCompletions(options.page, current, options.isSeen)
  if (cursor > current) options.store.write(key, cursor)
  return actions
}
