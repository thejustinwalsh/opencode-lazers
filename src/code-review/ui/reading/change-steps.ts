import type { CodeSelection } from "../model/selection.ts"
import type { ReviewCodeViewHandle } from "../renderer/code-view.tsx"
import type { ReviewSession } from "../session.ts"
import { createChangeTraversal } from "./change-traversal.ts"

/**
 * Previous/Next for the Changes panel. The reached region stays navigation state; the
 * discussion selection is read as the reader's explicit origin and never written here.
 */
export function createChangeSteps(input: {
  session(): ReviewSession | undefined
  handle(): ReviewCodeViewHandle | undefined
  /** The explicit, visible gutter or text selection. */
  selection(): CodeSelection | undefined
  /** The file at the top of the view. */
  topPath(handle: ReviewCodeViewHandle): string
  /** Supersede other navigation while keeping this traversal's reached region. */
  begin(): AbortSignal
}) {
  const traversal = createChangeTraversal()
  const step = (direction: 1 | -1) => {
    const s = input.session()
    const h = input.handle()
    if (!s || !h) return Promise.resolve()
    const signal = input.begin()
    const picked = input.selection()
    const topPath = input.topPath(h)
    const visible = h.visibleLine()
    return traversal.step({
      session: s,
      handle: h,
      topPath,
      selection: picked,
      reading:
        visible && visible.itemID === topPath
          ? {
              path: visible.itemID,
              side: visible.side === "deletions" ? "base" : "head",
              startLine: visible.line,
              endLine: visible.line,
            }
          : undefined,
      direction,
      signal,
      isCurrent: () =>
        !signal.aborted &&
        input.session() === s &&
        input.handle() === h &&
        input.selection() === picked,
    })
  }
  return { step, reset: traversal.reset, moved: traversal.moved }
}
