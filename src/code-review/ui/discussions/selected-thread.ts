import type { CodeReviewThread } from "../../discussions/contract.ts"
import type { ReviewAnchor } from "../model/anchor.ts"
import type { ReviewDiscussionsTransport } from "./transport.ts"

/** Reuse the current durable thread only when its entire source and selected range match. */
export async function selectedThreadForAnchor(input: {
  discussions?: Pick<ReviewDiscussionsTransport, "getThread">
  threadID?: string
  anchor?: ReviewAnchor
  signal: AbortSignal
}): Promise<CodeReviewThread | undefined> {
  if (!input.discussions || !input.threadID || !input.anchor?.range) return undefined
  try {
    const thread = await input.discussions.getThread(input.threadID, input.signal)
    return samePinnedSelection(thread, input.anchor) ? thread : undefined
  } catch {
    return undefined
  }
}

function samePinnedSelection(thread: CodeReviewThread, anchor: ReviewAnchor) {
  if (!anchor.range) return false
  const pinned = thread.anchor.source
  const selected = anchor.source
  const sameSource = (
    [
      "version",
      "projectID",
      "taskID",
      "planID",
      "attemptID",
      "comparisonID",
      "mode",
      "side",
      "path",
      "revision",
    ] as const
  ).every((key) => pinned[key] === selected[key])
  const range = thread.anchor.range
  const selection = anchor.range
  return (
    sameSource &&
    range.startLine === selection.startLine &&
    range.endLine === selection.endLine &&
    range.startCol === selection.startCol &&
    range.endCol === selection.endCol
  )
}
