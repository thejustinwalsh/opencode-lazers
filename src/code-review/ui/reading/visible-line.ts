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
      const rect = row.getBoundingClientRect()
      if (rect.bottom <= top || rect.height <= 0) continue
      const line = Number(row.dataset.line)
      if (!Number.isSafeInteger(line) || line < 1) continue
      const distance = Math.abs(rect.top - top)
      if (best && distance >= best.distance) continue
      const deletions =
        row.closest("[data-deletions]") || row.dataset.lineType === "change-deletion"
      best = {
        anchor: {
          itemID: item.id,
          line,
          side: deletions ? "deletions" : "additions",
          offset: rect.top - top,
        },
        distance,
      }
    }
  }
  return best?.anchor
}
