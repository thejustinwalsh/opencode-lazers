import type { ReviewNavigation } from "../state.ts"
import type { ReviewSession, FileView } from "../session.ts"
import type { ReviewCodeViewHandle } from "../renderer/code-view.tsx"
import type { CodeSelection } from "../model/selection.ts"
import { ensureNavigationSource } from "./ensure-navigation-source.ts"

type NavigationSession = Pick<
  ReviewSession,
  "comparison" | "files" | "file" | "view" | "ensure" | "ensureSource" | "signal"
>
type NavigationHandle = Pick<ReviewCodeViewHandle, "select" | "scrollTo">
type NavigationFile = NonNullable<ReturnType<ReviewSession["file"]>>

export async function applyReviewTarget(input: {
  session: NavigationSession
  handle: NavigationHandle
  target: ReviewNavigation
  isCurrent(): boolean
  signal?: AbortSignal
  clearTarget(): void
  notify(message: string): void
  select(selection: CodeSelection): void
}) {
  const location = prepareNavigation(input)
  if (!location) return
  const ready = await loadNavigation(input, location)
  if (!ready) return
  applyNavigation(input, location)
}

type PreparedNavigation = {
  itemID: string
  side: "base" | "head"
  startLine?: number
  endLine?: number
}

function prepareNavigation(
  input: Parameters<typeof applyReviewTarget>[0],
): PreparedNavigation | undefined {
  if (!pinnedComparisonMatches(input)) return undefined
  const located = locateNavigationSource(input)
  if (!located) return undefined
  const { target } = input
  return {
    itemID: located.itemID,
    side: located.source.side === "base" ? "base" : "head",
    ...(target.startLine ? { startLine: target.startLine } : {}),
    ...(target.endLine ? { endLine: target.endLine } : {}),
  }
}

function pinnedComparisonMatches(input: Parameters<typeof applyReviewTarget>[0]) {
  const { target, session } = input
  if (!target.comparisonID || session.comparison.identity.comparisonID === target.comparisonID)
    return true
  rejectNavigation(input, "This pinned comparison is outdated.")
  return false
}

function locateNavigationSource(input: Parameters<typeof applyReviewTarget>[0]) {
  const { session, target } = input
  const path = target.path
  if (!path) {
    input.clearTarget()
    return undefined
  }
  const file = findNavigationFile(session.files(), path, target.side)
  if (!file || file.status === "unavailable")
    return rejectNavigation(input, "This path is not present in the selected comparison.")
  const side = navigationSide(file, path, target.side)
  const source = selectedSource(file, side)
  const sourcePath = sourcePathForSide(file, side)
  if (!source || sourcePath !== path)
    return rejectNavigation(input, "This source side is not present in the selected comparison.")
  return { itemID: file.path, source }
}

function findNavigationFile(
  files: readonly NavigationFile[],
  path: string,
  side: ReviewNavigation["side"],
) {
  return files.find((file) => navigationFileMatches(file, path, side))
}

function navigationFileMatches(file: NavigationFile, path: string, side: ReviewNavigation["side"]) {
  if (side === "base") return (file.baseInventory.path || file.path) === path
  if (side) return (file.headInventory.path || file.path) === path
  return (
    file.path === path ||
    (file.baseInventory.path || file.path) === path ||
    (file.headInventory.path || file.path) === path
  )
}

function navigationSide(
  file: NavigationFile,
  path: string,
  side: ReviewNavigation["side"],
): ReviewNavigation["side"] {
  return side ?? ((file.headInventory.path || file.path) === path ? "head" : "base")
}

function sourcePathForSide(file: NavigationFile, side: ReviewNavigation["side"]) {
  return side === "base"
    ? file.baseInventory.path || file.path
    : file.headInventory.path || file.path
}

function selectedSource(
  file: NonNullable<ReturnType<ReviewSession["file"]>>,
  side: ReviewNavigation["side"],
) {
  return side === "base" ? file.base : side ? file.head : (file.head ?? file.base)
}

function rejectNavigation(
  input: Parameters<typeof applyReviewTarget>[0],
  reason: string,
): undefined {
  input.notify(`${reason} No location was applied.`)
  input.clearTarget()
  return undefined
}

async function loadNavigation(
  input: Parameters<typeof applyReviewTarget>[0],
  location: PreparedNavigation,
) {
  await ensureNavigationSource(input.session as ReviewSession, location.itemID, input.signal)
  if (!input.isCurrent() || input.session.signal.aborted) return false
  const reason = navigationFailure(input.session.view(location.itemID))
  if (reason) {
    rejectNavigation(input, reason)
    return false
  }
  return true
}

function applyNavigation(
  input: Parameters<typeof applyReviewTarget>[0],
  location: PreparedNavigation,
) {
  if (!location.startLine) {
    input.handle.scrollTo({ type: "item", id: location.itemID, align: "start" })
    input.clearTarget()
    return
  }
  const range = {
    start: location.startLine,
    end: location.endLine ?? location.startLine,
    side: location.side === "base" ? "deletions" : "additions",
  } as const
  input.handle.select({ id: location.itemID, range })
  input.handle.scrollTo({ type: "range", id: location.itemID, range, align: "center" })
  input.select({
    path: location.itemID,
    side: location.side,
    startLine: range.start,
    endLine: range.end,
  })
  input.clearTarget()
}

function navigationFailure(view: FileView): string | undefined {
  switch (view.phase) {
    case "ready":
      return undefined
    case "failed":
      return view.error
    case "opaque":
      return "The pinned path is not text."
    case "unavailable":
      return view.reason
    default:
      return "The pinned source could not be loaded."
  }
}
