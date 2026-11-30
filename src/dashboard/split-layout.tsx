import { onCleanup } from "solid-js"
import type { JSX } from "solid-js"

const MIN = 25
const MAX = 75

/** Two direct content regions; the caller owns the split preference. */
export function DashboardSplitLayout(props: {
  primary: JSX.Element
  companion: JSX.Element
  split: number
  onSplit: (percentage: number) => void
}) {
  let grid!: HTMLDivElement
  let divider!: HTMLDivElement
  let drag: { pointer: number; grab: number } | undefined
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
    <div class="lazers-dashboard">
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
            resize(props.split + step)
          }}
          on:pointerdown={(event) => {
            if (event.button !== 0 || drag) return
            divider.setPointerCapture(event.pointerId)
            drag = {
              pointer: event.pointerId,
              grab: event.clientX - divider.getBoundingClientRect().left,
            }
          }}
          on:pointermove={(event) => {
            if (!drag || event.pointerId !== drag.pointer) return
            const { width, left } = grid.getBoundingClientRect()
            if (width > 0) resize(((event.clientX - left - drag.grab) / width) * 100)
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
