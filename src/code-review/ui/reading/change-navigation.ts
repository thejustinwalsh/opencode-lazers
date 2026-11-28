import type { CodeSelection } from "../model/selection.ts"
import type { ReviewCodeViewHandle } from "../renderer/code-view.tsx"
import type { ReviewSession } from "../session.ts"
import { changeCandidates } from "./navigation.ts"

const CANDIDATES_PER_STEP = 16

export type ChangeNavigationResult = {
  targetPath?: string
  afterPath?: string
  more: boolean
}

/** Move through loaded or near-loaded file changes using the session's rendered order. */
export async function navigateReviewChange(input: {
  session: ReviewSession
  handle: ReviewCodeViewHandle
  currentPath: string | undefined
  selection: CodeSelection | undefined
  direction: 1 | -1
  afterPath?: string
  isCurrent(): boolean
}): Promise<ChangeNavigationResult> {
  const { session, handle, currentPath, selection, direction } = input
  if (!input.afterPath && selection && currentPath && selection.path === currentPath) {
    const state = session.view(currentPath)
    if (state.phase === "ready") {
      const sameFile = state.regions.find((region) =>
        direction === 1 ? region.line > selection.endLine : region.endLine < selection.startLine,
      )
      if (sameFile) {
        handle.scrollTo({
          type: "line",
          id: currentPath,
          lineNumber: sameFile.line,
          side: sameFile.side,
          align: "start",
        })
        return { more: false, targetPath: currentPath }
      }
    }
  }

  const candidates = changeCandidates(session.files(), currentPath, direction, input.afterPath)
  const bounded = candidates.slice(0, CANDIDATES_PER_STEP)
  for (const file of bounded) {
    await session.ensure(file.path)
    if (!input.isCurrent()) return { more: false }
    const state = session.view(file.path)
    if (state.phase !== "ready" || state.regions.length === 0) continue
    const region = direction === 1 ? state.regions[0]! : state.regions.at(-1)!
    handle.scrollTo({
      type: "line",
      id: file.path,
      lineNumber: region.line,
      side: region.side,
      align: "start",
    })
    return { more: false, targetPath: file.path }
  }
  return {
    more: candidates.length > bounded.length,
    afterPath: bounded.at(-1)?.path,
  }
}
