import type { CodeViewLineSelection, CodeViewScrollTarget } from "@pierre/diffs"

export type ReadingViewport = {
  renderedIDs(): string[]
  topOf(id: string): number | undefined
  scrollTop(): number
  selection(): CodeViewLineSelection | null
  scrollTo(target: CodeViewScrollTarget): void
  select(selection: CodeViewLineSelection | null): void
}

export type ReadingAnchor = {
  itemID: string | undefined
  offset: number
  scrollTop: number
  selection: CodeViewLineSelection | null
}

/** Capture a file and pixel offset, not a list index that changes when inventory arrives. */
export function captureReadingAnchor(view: ReadingViewport): ReadingAnchor {
  const scrollTop = view.scrollTop()
  const candidates = view
    .renderedIDs()
    .map((itemID) => ({ itemID, top: view.topOf(itemID) }))
    .filter((item): item is { itemID: string; top: number } => item.top !== undefined)
  const item = candidates.filter((candidate) => candidate.top <= scrollTop).at(-1) ?? candidates[0]
  return {
    itemID: item?.itemID,
    offset: item ? scrollTop - item.top : 0,
    scrollTop,
    selection: view.selection(),
  }
}

/** Restore only identities still present; a missing selection is cleared instead of retargeted. */
export function restoreReadingAnchor(
  view: ReadingViewport,
  anchor: ReadingAnchor,
  itemIDs: ReadonlySet<string>,
) {
  const selection = anchor.selection && itemIDs.has(anchor.selection.id) ? anchor.selection : null
  view.select(selection)
  const top = anchor.itemID && itemIDs.has(anchor.itemID) ? view.topOf(anchor.itemID) : undefined
  view.scrollTo({
    type: "position",
    position: Math.max(0, top === undefined ? anchor.scrollTop : top + anchor.offset),
  })
}
