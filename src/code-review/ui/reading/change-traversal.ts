import type { CodeSelection } from "../model/selection.ts"
import type { ReviewCodeViewHandle } from "../renderer/code-view.tsx"
import type { ReviewSession } from "../session.ts"
import { navigateReviewChange } from "./change-navigation.ts"

type TraversalInput = {
  session: ReviewSession
  handle: ReviewCodeViewHandle
  topPath: string
  /** The reader's explicit, visible selection; it always wins over the reached region. */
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
    reached && reached.session === input.session && reached.handle === input.handle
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
      reached = { session: input.session, handle: input.handle, selection: result.selection }
    cursor = nextCursor(input, currentPath, origin, result)
  }

  const originOf = (input: TraversalInput) =>
    input.selection ?? reachedOrigin(input) ?? input.reading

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
