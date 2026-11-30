import type { CodeSelection } from "../model/selection.ts"
import type { ReviewCodeViewHandle } from "../renderer/code-view.tsx"
import type { ReviewSession } from "../session.ts"
import { changeCandidates } from "./navigation.ts"
import { ensureNavigationSource } from "../loading/ensure-navigation-source.ts"

const CANDIDATES_PER_STEP = 16

export type ChangeNavigationResult = {
  targetPath?: string
  afterPath?: string
  more: boolean
  selection?: CodeSelection
}

type NavigationInput = {
  session: ReviewSession
  handle: ReviewCodeViewHandle
  currentPath: string | undefined
  selection: CodeSelection | undefined
  direction: 1 | -1
  afterPath?: string
  isCurrent(): boolean
  signal?: AbortSignal
}

/** Move through loaded or near-loaded file changes using the session's rendered order. */
export async function navigateReviewChange(
  input: NavigationInput,
): Promise<ChangeNavigationResult> {
  if (!input.isCurrent()) return { more: false }
  await prepareCurrentFile(input)
  if (!input.isCurrent()) return { more: false }
  const first = firstCurrentRegion(input)
  if (first) return first
  return navigateWithinFile(input) ?? navigateAcrossFiles(input)
}

async function prepareCurrentFile(input: NavigationInput) {
  if (input.afterPath || !input.currentPath) return
  const phase = input.session.view(input.currentPath).phase
  if (phase === "waiting" || phase === "loading")
    await ensureNavigationSource(input.session, input.currentPath, input.signal)
}

function firstCurrentRegion(input: NavigationInput): ChangeNavigationResult | undefined {
  if (input.afterPath || !input.currentPath || input.selection) return undefined
  const state = input.session.view(input.currentPath)
  if (state.phase !== "ready") return undefined
  const region = input.direction === 1 ? state.regions[0] : state.regions.at(-1)
  if (!region) return undefined
  input.handle.scrollTo({
    type: "line",
    id: input.currentPath,
    lineNumber: region.line,
    side: region.side,
    align: "start",
  })
  return {
    more: false,
    targetPath: input.currentPath,
    selection: regionSelection(input.currentPath, region),
  }
}

function navigateWithinFile(input: NavigationInput): ChangeNavigationResult | undefined {
  const { session, handle, currentPath, selection, direction, afterPath } = input
  if (afterPath || !selection || !currentPath || selection.path !== currentPath) return undefined
  const state = session.view(currentPath)
  if (state.phase !== "ready") return undefined
  const region = adjacentRegion(state.regions, selection, direction)
  if (!region) return undefined
  handle.scrollTo({
    type: "line",
    id: currentPath,
    lineNumber: region.line,
    side: region.side,
    align: "start",
  })
  return { more: false, targetPath: currentPath, selection: regionSelection(currentPath, region) }
}

function adjacentRegion(
  all: Extract<ReturnType<ReviewSession["view"]>, { phase: "ready" }>["regions"],
  selection: CodeSelection,
  direction: 1 | -1,
) {
  const side = selection.side === "base" ? "deletions" : "additions"
  const regions = direction === 1 ? all : [...all].reverse()
  const current = all.findIndex(
    (item) =>
      item.side === side && item.line <= selection.endLine && item.endLine >= selection.startLine,
  )
  if (current >= 0) return all[current + direction]
  return regions.find((item) => {
    // A region of the other side sits just before its peer line on this side.
    const start =
      item.side === side ? item.line : item.peer === undefined ? undefined : item.peer - 0.5
    const end = item.side === side ? item.endLine : start
    if (start === undefined || end === undefined) return false
    return direction === 1 ? start > selection.endLine : end < selection.startLine
  })
}

async function navigateAcrossFiles(input: NavigationInput): Promise<ChangeNavigationResult> {
  const { session, handle, currentPath, direction } = input
  const candidates = changeCandidates(session.files(), currentPath, direction, input.afterPath)
  const bounded = candidates.slice(0, CANDIDATES_PER_STEP)
  for (const file of bounded) {
    await ensureNavigationSource(session, file.path, input.signal)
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
    return { more: false, targetPath: file.path, selection: regionSelection(file.path, region) }
  }
  return {
    more: candidates.length > bounded.length,
    afterPath: bounded.at(-1)?.path,
  }
}

function regionSelection(
  path: string,
  region: { side: "additions" | "deletions"; line: number; endLine: number },
): CodeSelection {
  return {
    path,
    side: region.side === "deletions" ? "base" : "head",
    startLine: region.line,
    endLine: region.endLine,
  }
}
