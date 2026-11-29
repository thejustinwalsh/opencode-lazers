export type VisibleLine = {
  itemID: string
  line: number
  side: "additions" | "deletions"
  offset: number
}

/** The first source row intersecting the viewport, measured in the rendered shadow trees. */
export function visibleLine(
  container: HTMLElement,
  items: readonly { id: string; element: HTMLElement }[],
): VisibleLine | undefined {
  const top = container.getBoundingClientRect().top
  let best: { anchor: VisibleLine; distance: number } | undefined
  for (const item of items) {
    if (item.element.hasAttribute("data-lz-review-placeholder")) continue
    for (const row of item.element.shadowRoot?.querySelectorAll<HTMLElement>("[data-line]") ?? []) {
      const candidate = rowAnchor(item.id, row, top)
      if (candidate && (!best || candidate.distance < best.distance)) best = candidate
    }
  }
  return best?.anchor
}

function rowAnchor(itemID: string, row: HTMLElement, top: number) {
  const rect = row.getBoundingClientRect()
  const line = Number(row.dataset.line)
  if (rect.bottom <= top || rect.height <= 0 || !Number.isSafeInteger(line) || line < 1)
    return undefined
  const deletions = row.closest("[data-deletions]") || row.dataset.lineType === "change-deletion"
  return {
    anchor: {
      itemID,
      line,
      side: deletions ? ("deletions" as const) : ("additions" as const),
      offset: rect.top - top,
    },
    distance: Math.abs(rect.top - top),
  }
}
