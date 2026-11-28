import type { ReviewNavigation } from "../state.ts"
import type { ReviewSession, FileView } from "../session.ts"
import type { ReviewCodeViewHandle } from "../renderer/code-view.tsx"
import type { CodeSelection } from "../model/selection.ts"

type NavigationSession = Pick<ReviewSession, "comparison" | "file" | "view" | "ensure" | "signal">
type NavigationHandle = Pick<ReviewCodeViewHandle, "select" | "scrollTo">

export async function applyReviewTarget(input: {
  session: NavigationSession
  handle: NavigationHandle
  target: ReviewNavigation
  isCurrent(): boolean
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
  path: string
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
    path: located.path,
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
  const file = session.file(path)
  if (!file || file.status === "unavailable")
    return rejectNavigation(input, "This path is not present in the selected comparison.")
  const source = selectedSource(file, target.side)
  if (!source || (target.side && source.side !== target.side))
    return rejectNavigation(input, "This source side is not present in the selected comparison.")
  return { path, source }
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
  await input.session.ensure(location.path)
  if (!input.isCurrent() || input.session.signal.aborted) return false
  const reason = navigationFailure(input.session.view(location.path))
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
    input.handle.scrollTo({ type: "item", id: location.path, align: "start" })
    input.clearTarget()
    return
  }
  const range = {
    start: location.startLine,
    end: location.endLine ?? location.startLine,
    side: location.side === "base" ? "deletions" : "additions",
  } as const
  input.handle.select({ id: location.path, range })
  input.handle.scrollTo({ type: "range", id: location.path, range, align: "center" })
  input.select({
    path: location.path,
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
