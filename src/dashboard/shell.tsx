import { For, createSignal, onCleanup } from "solid-js"
import type { Ui } from "@opencode/plugin/gui"
import { DetailsPane } from "../details-pane.tsx"
import { RadarFlowCanvas } from "../radar/flow-view.tsx"
import type { FlowSelection } from "../radar/flow-model.ts"
import { previewFlow, previewTasks } from "./preview.ts"

export function DashboardShell(props: {
  ui: Ui
  preferences: {
    split: number
    selected: string
    detailOpen: boolean
    detailSize: number
    flow: FlowSelection
  }
}) {
  const prefs = props.preferences
  const [split, setSplit] = createSignal(prefs.split)
  const [selected, setSelected] = createSignal(prefs.selected)
  const [open, setOpen] = createSignal(prefs.detailOpen)
  const [size, setSize] = createSignal(prefs.detailSize)
  const [flow, setFlow] = createSignal<FlowSelection>(prefs.flow)
  let root: HTMLDivElement | undefined
  let stopDrag: (() => void) | undefined
  onCleanup(() => stopDrag?.())
  const resize = (value: number) => {
    const next = Math.max(25, Math.min(75, value))
    prefs.split = next
    setSplit(next)
  }
  return (
    <div class="lazers-dashboard" ref={root} style={{ "--dashboard-split": `${split()}%` }}>
      <section class="lazers-dashboard-flow" aria-label="Sample Radar Flow">
        <h2>
          Radar Flow <small>Sample</small>
        </h2>
        <div class="lazers-dashboard-canvas">
          <RadarFlowCanvas
            model={previewFlow}
            selection={flow()}
            onSelect={(value) => {
              prefs.flow = value
              setFlow(value)
            }}
          />
        </div>
      </section>
      <div
        class="lazers-dashboard-divider"
        role="separator"
        aria-label="Resize dashboard panes"
        aria-orientation="vertical"
        aria-valuemin={25}
        aria-valuemax={75}
        aria-valuenow={Math.round(split())}
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault()
            resize(split() + (event.key === "ArrowLeft" ? -5 : 5))
          }
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          stopDrag?.()
          const handle = event.currentTarget
          handle.setPointerCapture?.(event.pointerId)
          const move = (e: PointerEvent) => {
            const rect = root?.getBoundingClientRect()
            if (rect?.width) resize(((e.clientX - rect.left) / rect.width) * 100)
          }
          const end = () => {
            handle.removeEventListener("pointermove", move)
            handle.removeEventListener("pointerup", end)
            handle.removeEventListener("pointercancel", end)
            stopDrag = undefined
          }
          stopDrag = end
          handle.addEventListener("pointermove", move)
          handle.addEventListener("pointerup", end)
          handle.addEventListener("pointercancel", end)
        }}
      />
      <section class="lazers-dashboard-companion" aria-label="Sample tasks">
        <h2>
          Tasks <small>Sample</small>
        </h2>
        <DetailsPane
          ui={props.ui}
          open={open()}
          onOpen={(value) => {
            prefs.detailOpen = value
            setOpen(value)
          }}
          size={size()}
          onSize={(value) => {
            prefs.detailSize = value
            setSize(value)
          }}
          empty="Select a sample task"
          header={previewTasks.find((task) => task.id === selected())?.title}
          top={
            <div class="lazers-dashboard-list">
              <For each={previewTasks}>
                {(task) => (
                  <button
                    type="button"
                    aria-pressed={selected() === task.id}
                    onClick={() => {
                      prefs.selected = task.id
                      setSelected(task.id)
                      prefs.detailOpen = true
                      setOpen(true)
                    }}
                  >
                    <span>{task.title}</span>
                    <small>{task.state}</small>
                  </button>
                )}
              </For>
            </div>
          }
        >
          <p class="lazers-dashboard-detail">
            {previewTasks.find((task) => task.id === selected())?.detail}
          </p>
          <p class="lazers-dashboard-detail">Layout preview only. These are not live records.</p>
        </DetailsPane>
      </section>
    </div>
  )
}
