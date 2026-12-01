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
  startChar?: number
  endChar?: number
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
    ...(target.startChar !== undefined ? { startChar: target.startChar } : {}),
    ...(target.endChar !== undefined ? { endChar: target.endChar } : {}),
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
  // An absent inventory side also falls back to the item path. It cannot win
  // over a real side (e.g. a base-only deletion or a moved declaration).
  const sides: ("base" | "head")[] = target.side
    ? [target.side === "base" ? "base" : "head"]
    : ["head", "base"]
  const files = session.files()
  for (const side of sides) {
    const file = files.find((entry) => matchesSource(entry, path, side))
    if (file) return { itemID: file.path, source: file[side]! }
  }
  return rejectNavigation(
    input,
    "This path or source side is not present in the selected comparison.",
  )
}

function matchesSource(file: NavigationFile, path: string, side: "base" | "head") {
  const inventory = side === "base" ? file.baseInventory : file.headInventory
  return file.status !== "unavailable" && file[side] && (inventory.path || file.path) === path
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
  const endLine = location.endLine ?? location.startLine
  const range = {
    start: location.startLine,
    end: endLine - Number(location.endChar === 0 && endLine > location.startLine),
    side: location.side === "base" ? "deletions" : "additions",
  } as const
  input.handle.select({ id: location.itemID, range })
  input.handle.scrollTo({ type: "range", id: location.itemID, range, align: "center" })
  input.select({
    path: location.itemID,
    side: location.side,
    startLine: range.start,
    endLine,
    ...(location.startChar !== undefined ? { startChar: location.startChar } : {}),
    ...(location.endChar !== undefined ? { endChar: location.endChar } : {}),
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
