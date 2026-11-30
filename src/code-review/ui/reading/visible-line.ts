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
  const viewport = container.getBoundingClientRect()
  const top = viewport.top
  const containing = items.find((item) => {
    const rect = item.element.getBoundingClientRect()
    return rect.height > 0 && rect.top <= top && rect.bottom > top
  })
  if (containing?.element.hasAttribute("data-lz-review-placeholder")) return undefined
  let best: { anchor: VisibleLine; distance: number } | undefined
  for (const item of items) {
    if (containing && item !== containing) continue
    if (item.element.hasAttribute("data-lz-review-placeholder")) continue
    for (const row of item.element.shadowRoot?.querySelectorAll<HTMLElement>("[data-line]") ?? []) {
      const candidate = rowAnchor(item.id, row, top, viewport.bottom)
      if (candidate && (!best || candidate.distance < best.distance)) best = candidate
    }
  }
  return best?.anchor
}

function rowAnchor(itemID: string, row: HTMLElement, top: number, bottom: number) {
  const rect = row.getBoundingClientRect()
  const line = Number(row.dataset.line)
  if (
    rect.bottom <= top ||
    rect.top >= bottom ||
    rect.height <= 0 ||
    !Number.isSafeInteger(line) ||
    line < 1
  )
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
