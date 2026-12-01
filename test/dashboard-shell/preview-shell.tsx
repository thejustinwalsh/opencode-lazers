import { For, createSignal } from "solid-js"
import type { Ui } from "@opencode/plugin/gui"
import { DetailsPane } from "../../src/details-pane.tsx"
import { RadarFlowCanvas } from "../../src/radar/flow-view.tsx"
import type { FlowSelection } from "../../src/radar/flow-model.ts"
import { previewFlow, previewTasks } from "./preview.ts"
import { DashboardSplitLayout } from "../../src/dashboard/split-layout.tsx"

export function DashboardPreview(props: {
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
  return (
    <DashboardSplitLayout
      split={split()}
      onSplit={(value) => {
        prefs.split = value
        setSplit(value)
      }}
      primary={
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
      }
      companion={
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
      }
    />
  )
}
