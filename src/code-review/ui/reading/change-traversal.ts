import type { CodeSelection } from "../model/selection.ts"
import type { ReviewCodeViewHandle } from "../renderer/code-view.tsx"
import type { ReviewSession } from "../session.ts"
import { navigateReviewChange } from "./change-navigation.ts"

type TraversalInput = {
  session: ReviewSession
  handle: ReviewCodeViewHandle
  topPath: string
  /** The reader's explicit, visible selection; a different one discards the reached region. */
  selection: CodeSelection | undefined
  /** The reading row, used when there is neither a selection nor a reached region. */
  reading?: CodeSelection
  direction: 1 | -1
  isCurrent(): boolean
  signal?: AbortSignal
}

type TraversalCursor = {
  session: ReviewSession
  origin: string
  direction: 1 | -1
  selection: CodeSelection | undefined
  afterPath: string
}

/** The region the last step reached: navigation state, never the discussion selection. */
type ReachedRegion = {
  session: ReviewSession
  handle: ReviewCodeViewHandle
  /** The explicit selection in force when it was reached; any other selection invalidates it. */
  from: CodeSelection | undefined
  selection: CodeSelection
}

export function createChangeTraversal() {
  let cursor: TraversalCursor | undefined
  let reached: ReachedRegion | undefined
  let revision = 0

  /** Forget everything: explicit selection, user input, jumps, other navigation, remounts. */
  const reset = () => {
    revision++
    cursor = undefined
    reached = undefined
  }

  /** The view moved to another file: only the cross-file continuation is stale. */
  const moved = () => {
    cursor = undefined
  }

  const reachedOrigin = (input: TraversalInput) =>
    reached &&
    reached.session === input.session &&
    reached.handle === input.handle &&
    reached.from === input.selection
      ? reached.selection
      : undefined

  const step = async (input: TraversalInput) => {
    const origin = originOf(input)
    const currentPath = origin?.path ?? (input.topPath || input.session.files()[0]?.path)
    if (!currentPath) return

    const request = ++revision
    const isCurrent = () => request === revision && input.isCurrent()
    const afterPath = continuationPath(cursor, input, currentPath, origin)
    const result = await navigateReviewChange({
      session: input.session,
      handle: input.handle,
      currentPath,
      selection: origin,
      direction: input.direction,
      isCurrent,
      signal: input.signal,
      ...(afterPath ? { afterPath } : {}),
    })
    if (request === revision) record(input, currentPath, origin, result)
  }

  const record = (
    input: TraversalInput,
    currentPath: string,
    origin: CodeSelection | undefined,
    result: Awaited<ReturnType<typeof navigateReviewChange>>,
  ) => {
    if (!input.isCurrent()) {
      cursor = undefined
      return
    }
    if (result.selection)
      reached = {
        session: input.session,
        handle: input.handle,
        from: input.selection,
        selection: result.selection,
      }
    cursor = nextCursor(input, currentPath, origin, result)
  }

  // A region reached under the same explicit selection continues from there; otherwise the
  // explicit selection, then the reading row, is the origin.
  const originOf = (input: TraversalInput) =>
    reachedOrigin(input) ?? input.selection ?? input.reading

  return { reset, moved, step }
}

function continuationPath(
  cursor: TraversalCursor | undefined,
  input: TraversalInput,
  currentPath: string,
  origin: CodeSelection | undefined,
) {
  if (!cursor) return undefined
  if (cursor.session !== input.session || cursor.origin !== currentPath) return undefined
  if (cursor.direction !== input.direction || !sameSelection(cursor.selection, origin))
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
  selection: CodeSelection | undefined,
  result: Awaited<ReturnType<typeof navigateReviewChange>>,
): TraversalCursor | undefined {
  if (!result.more || !result.afterPath) return undefined
  return {
    session: input.session,
    origin,
    direction: input.direction,
    selection,
    afterPath: result.afterPath,
  }
}
