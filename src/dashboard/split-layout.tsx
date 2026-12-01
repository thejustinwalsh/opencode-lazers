import { onCleanup } from "solid-js"
import type { JSX } from "solid-js"

const MIN = 25
const MAX = 75

const inlineOffset = (x: number, bounds: DOMRect, rtl: boolean) =>
  rtl ? bounds.right - x : x - bounds.left

/** Two direct content regions; the caller owns the split preference. */
export function DashboardSplitLayout(props: {
  primary: JSX.Element
  companion: JSX.Element
  split: number
  onSplit: (percentage: number) => void
}) {
  let grid!: HTMLDivElement
  let divider!: HTMLDivElement
  let drag: { pointer: number; grab: number; rtl: boolean } | undefined
  const isRTL = () => window.getComputedStyle(grid).direction === "rtl"
  const resize = (value: number) => props.onSplit(Math.max(MIN, Math.min(MAX, value)))
  const endDrag = () => {
    const pointer = drag?.pointer
    drag = undefined
    if (pointer !== undefined && divider.hasPointerCapture(pointer)) {
      divider.releasePointerCapture(pointer)
    }
  }
  const finish = (event: PointerEvent) => {
    if (event.pointerId === drag?.pointer) endDrag()
  }
  onCleanup(endDrag)

  return (
    <div class="lazers-dashboard lazers-dashboard-dialog">
      <div
        class="lazers-dashboard-split"
        ref={(element) => {
          grid = element
        }}
        style={{ "--dashboard-split": `${props.split}%` }}
      >
        <div class="lazers-dashboard-region">{props.primary}</div>
        <div
          class="lazers-dashboard-divider"
          ref={(element) => {
            divider = element
          }}
          role="separator"
          aria-label="Resize dashboard panes"
          aria-orientation="vertical"
          aria-valuemin={MIN}
          aria-valuemax={MAX}
          aria-valuenow={Math.round(props.split)}
          tabIndex={0}
          onKeyDown={(event) => {
            const step = { ArrowLeft: -5, ArrowRight: 5, Home: -100, End: 100 }[event.key]
            if (typeof step !== "number") return
            event.preventDefault()
            const arrow = event.key === "ArrowLeft" || event.key === "ArrowRight"
            resize(props.split + (arrow && isRTL() ? -step : step))
          }}
          on:pointerdown={(event) => {
            if (event.button !== 0 || drag) return
            divider.setPointerCapture(event.pointerId)
            const rtl = isRTL()
            drag = {
              pointer: event.pointerId,
              grab: inlineOffset(event.clientX, divider.getBoundingClientRect(), rtl),
              rtl,
            }
          }}
          on:pointermove={(event) => {
            if (!drag || event.pointerId !== drag.pointer) return
            const bounds = grid.getBoundingClientRect()
            if (bounds.width > 0) {
              const position = inlineOffset(event.clientX, bounds, drag.rtl) - drag.grab
              resize((position / bounds.width) * 100)
            }
          }}
          on:pointerup={finish}
          on:pointercancel={finish}
          on:lostpointercapture={finish}
        />
        <div class="lazers-dashboard-region">{props.companion}</div>
      </div>
    </div>
  )
}
