import type { CodeSelection } from "../model/selection.ts"
import type { ReviewCodeViewHandle } from "../renderer/code-view.tsx"
import type { ReviewSession } from "../session.ts"
import { navigateReviewChange } from "./change-navigation.ts"

type TraversalInput = {
  session: ReviewSession
  handle: ReviewCodeViewHandle
  topPath: string
  selection: CodeSelection | undefined
  direction: 1 | -1
  isCurrent(): boolean
  signal?: AbortSignal
  onTarget?(selection: CodeSelection): void
}

type TraversalCursor = {
  session: ReviewSession
  origin: string
  direction: 1 | -1
  selection: CodeSelection | undefined
  afterPath: string
}

export function createChangeTraversal() {
  let cursor: TraversalCursor | undefined
  let revision = 0

  const reset = () => {
    revision++
    cursor = undefined
  }

  const step = async (input: TraversalInput) => {
    const currentPath = input.selection?.path ?? (input.topPath || input.session.files()[0]?.path)
    if (!currentPath) return

    const request = ++revision
    const isCurrent = () => request === revision && input.isCurrent()
    const afterPath = continuationPath(cursor, input, currentPath)
    const result = await navigateReviewChange({
      session: input.session,
      handle: input.handle,
      currentPath,
      selection: input.selection,
      direction: input.direction,
      isCurrent,
      signal: input.signal,
      ...(afterPath ? { afterPath } : {}),
    })
    if (request !== revision) return
    if (result.selection && input.isCurrent()) input.onTarget?.(result.selection)
    cursor = input.isCurrent() ? nextCursor(input, currentPath, result) : undefined
  }

  return { reset, step }
}

function continuationPath(
  cursor: TraversalCursor | undefined,
  input: TraversalInput,
  currentPath: string,
) {
  if (!cursor) return undefined
  if (cursor.session !== input.session || cursor.origin !== currentPath) return undefined
  if (cursor.direction !== input.direction || !sameSelection(cursor.selection, input.selection))
    return undefined
  return cursor.afterPath
}

function sameSelection(left: CodeSelection | undefined, right: CodeSelection | undefined) {
  if (!left || !right) return left === right
  return (
    left.path === right.path &&
    left.side === right.side &&
    left.startLine === right.startLine &&
    left.endLine === right.endLine &&
    left.startChar === right.startChar &&
    left.endChar === right.endChar
  )
}

function nextCursor(
  input: TraversalInput,
  origin: string,
  result: Awaited<ReturnType<typeof navigateReviewChange>>,
): TraversalCursor | undefined {
  if (!result.more || !result.afterPath) return undefined
  return {
    session: input.session,
    origin,
    direction: input.direction,
    selection: input.selection,
    afterPath: result.afterPath,
  }
}
