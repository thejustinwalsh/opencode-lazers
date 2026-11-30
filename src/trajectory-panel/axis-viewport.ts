import { createEffect, on, type Accessor } from "solid-js"
import { linearAxis } from "./axis.ts"
import type { Timeline } from "./projection.ts"
import { clampScroll, type Viewport } from "./viewport.ts"

type TimeAxis = Pick<Timeline, "origin" | "durationMs" | "axis">
const axisOf = (line: TimeAxis) => line.axis ?? linearAxis(line.durationMs)

/** The host stream follows real time, not compressed percentages. */
export function visibleTimeRange(line: TimeAxis, pan: number, zoom: number) {
  if (line.origin === null) return undefined
  const axis = axisOf(line)
  return {
    from: line.origin + axis.elapsed(pan * 100),
    to: line.origin + axis.elapsed((pan + 1 / zoom) * 100),
  }
}

/** Preserve the selected time if visible, otherwise the viewport's centre, across new frames. */
export function reanchorAxis(
  previous: TimeAxis,
  next: TimeAxis,
  view: Viewport,
  fitPx: number,
  selectedAt?: number | null,
): Viewport {
  if (previous.origin === null || next.origin === null || fitPx <= 0) return view
  const old = axisOf(previous)
  const width = fitPx * view.zoom
  const selectedPx =
    selectedAt == null
      ? -1
      : (old.place(selectedAt - previous.origin) / 100) * width - view.scrollLeft
  const anchorPx = selectedPx >= 0 && selectedPx <= fitPx ? selectedPx : fitPx / 2
  const time = previous.origin + old.elapsed(((view.scrollLeft + anchorPx) / width) * 100)
  const scrollLeft = (axisOf(next).place(time - next.origin) / 100) * width - anchorPx
  return { zoom: view.zoom, scrollLeft: clampScroll(scrollLeft, view.zoom, fitPx) }
}

/** Uses the panel's existing viewport owner; no retained event history or separate pan state. */
export function preserveAxisViewport(input: {
  timeline: Accessor<Timeline | undefined>
  taskID: Accessor<string | null | undefined>
  view(): Viewport
  fitPx(): number
  selectedAt(): number | null | undefined
  commit(view: Viewport): void
  range(value: ReturnType<typeof visibleTimeRange>): void
}) {
  createEffect(
    on(
      () => [input.timeline(), input.taskID(), input.view()] as const,
      ([next, key, current], previous) => {
        if (!next) return input.range(undefined)
        let view = current
        if (previous?.[0] && next !== previous[0] && key === previous[1]) {
          view = reanchorAxis(previous[0], next, current, input.fitPx(), input.selectedAt())
          input.commit(view)
        }
        const pan = view.scrollLeft / (input.fitPx() * view.zoom)
        input.range(visibleTimeRange(next, pan, view.zoom))
      },
    ),
  )
}
