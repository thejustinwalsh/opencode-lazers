import type { CompletionSweep, ReviewAttentionView } from "../contract.ts"
import type { ReviewAttentionCandidate } from "./candidates.ts"

/** The legacy cursor remains a floor for completions delivered before durable acknowledgement. */
export type CompletionCursorRow = { key: string; sequence: number; sweep?: CompletionSweep }

const sameSweep = (left: CompletionSweep, right: CompletionSweep) =>
  left.after === right.after && left.through === right.through

/** A sweep moves independently of acknowledgement; visits never remove pending work. */
export async function queryReviewAttention(options: {
  candidate: ReviewAttentionCandidate
  fetchReviewAttention(input: {
    sessionID: string
    completionCursor: number
    completionSweep?: CompletionSweep
  }): Promise<ReviewAttentionView>
  readCursor(key: string): CompletionCursorRow | undefined
  writeSweep(key: string, previous: CompletionSweep, next: CompletionSweep): void
  signal?: AbortSignal
}) {
  const { server, project, sessionID } = options.candidate
  const key = JSON.stringify([server, project])
  const cursor = options.readCursor(key)
  const floor = cursor?.sequence ?? 0
  const sweep = cursor?.sweep ?? { after: floor, through: null }
  const input = { sessionID, completionCursor: floor }
  const view = await options
    .fetchReviewAttention({ ...input, completionSweep: sweep })
    .catch(() => {
      options.signal?.throwIfAborted()
      // A mixed-version host may reject the new input. Keep ordinary notices available;
      // don't fall back to sending completions without the acknowledgement protocol.
      return options.fetchReviewAttention(input)
    })
  if (!view.ok) return []
  const next = view.autoMergeCompletions.sweep
  if (!next) return view.actions
  options.signal?.throwIfAborted()
  if (!sameSweep(sweep, next)) options.writeSweep(key, sweep, next)
  return [...view.actions, ...view.autoMergeCompletions.items.map(({ action }) => action)]
}
