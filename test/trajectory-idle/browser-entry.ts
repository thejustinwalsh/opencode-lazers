import { mountPanel } from "../../website/demo/src/host.tsx"
import { streamAnswers } from "../../website/demo/src/panels/stream-answers.ts"
import { setupTrajectoryPanel } from "../../src/trajectory-panel/panel.tsx"
import { Streams } from "../../src/streams/contract.ts"
import { taskScheduleColumns } from "../../src/streams/sources/tasks-ref.ts"
import {
  trajectoryAttemptColumns,
  trajectoryEventColumns,
  trajectoryEventDetail,
  trajectoryEffortColumns,
  trajectoryEffortDetail,
  trajectoryTranscriptColumns,
} from "../../src/streams/sources/trajectory-ref.ts"
import type { Columns } from "../../src/streams/frame.ts"

declare const IDLE_PROBE_FIXTURE: Record<string, Record<string, unknown>[]>
const rows = IDLE_PROBE_FIXTURE
const sources: Record<string, { columns: Columns; key: string[]; detail?: Columns }> = {
  "tasks.schedule": { columns: taskScheduleColumns, key: ["task_id"] },
  "trajectory.attempts": { columns: trajectoryAttemptColumns, key: ["id"] },
  "trajectory.events": {
    columns: trajectoryEventColumns,
    key: ["ref"],
    detail: trajectoryEventDetail,
  },
  "trajectory.effort": {
    columns: trajectoryEffortColumns,
    key: ["id"],
    detail: trajectoryEffortDetail,
  },
  "trajectory.transcript": { columns: trajectoryTranscriptColumns, key: ["id"] },
}
let active = false
const streams = streamAnswers(sources, (open) => {
  let items = rows[open.source] ?? []
  if (open.source === "trajectory.events" && active)
    items = [
      ...items,
      {
        ref: "step:long",
        kind: "assistant-step",
        message_id: "long",
        at: rows["trajectory.attempts"]![0]!.started_at,
        completed_at: rows["trajectory.attempts"]![0]!.last_event_at,
        sort_at: rows["trajectory.attempts"]![0]!.started_at,
        sort_key: "long",
        attempt_id: "a",
      },
    ]
  const kinds = open.filter.kinds as string[] | undefined
  if (kinds) items = items.filter((row) => kinds.includes(String(row.kind)))
  return items
})
const host = mountPanel(
  {
    panelID: "trajectory",
    tabTitle: "Trajectory",
    project: { canonical: "/idle-probe", id: "probe" },
    setup: (ctx) => setupTrajectoryPanel(ctx, { openTask() {} }),
    rpc: () => ({ [Streams.id]: streams }) as never,
    reads: () => [],
    changed: (_data: boolean, emit) => {
      for (const change of streams.changes()) emit(`rpc.${Streams.id}.changed`, change)
    },
    stores: {
      trajectoryView: {
        projects: {
          "/idle-probe": {
            scope: "project",
            selectedTaskID: "t",
            selectedReference: null,
            target: null,
            selectedKind: "",
            selectedRecordID: "",
            open: false,
          },
        },
      },
    },
  },
  document.getElementById("app")!,
  () => active,
)

const wait = async (predicate: () => boolean) => {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error("rendered state did not arrive")
}
const check = (ok: boolean, description: string) => {
  if (!ok) throw new Error(description)
}
const toolTimeX = () => {
  const mark = document.querySelector<HTMLElement>('[data-mark-id="m2:tool:c2"]')!
  const track = mark.parentElement!.getBoundingClientRect()
  // Hit targets can switch between a centred point and a span as the scale changes.
  return track.x + (parseFloat(mark.style.left) / 100) * track.width
}
const measure = () => {
  const scroller = document.querySelector<HTMLElement>(".lazers-trajectory-scroll")!
  return {
    viewport: innerWidth,
    body: document.body.scrollWidth,
    scroll: scroller?.scrollWidth,
    client: scroller?.clientWidth,
    left: scroller?.scrollLeft,
    zoom: scroller?.dataset.zoomed,
    markX: toolTimeX(),
    idle: document.querySelectorAll(".lazers-trajectory-idle").length,
  }
}

async function run() {
  await wait(() => document.querySelectorAll(".lazers-trajectory-idle").length === 1)
  const before = measure()
  check(before.body <= innerWidth, "page-level horizontal overflow")
  const zoom = document.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!
  check(zoom && !zoom.disabled, "accessible zoom control missing")
  for (let step = 0; step < 4; step++) zoom.click()
  await wait(() => !document.querySelector<HTMLButtonElement>('[aria-label="Zoom out"]')!.disabled)
  const tool = () => document.querySelector<HTMLElement>('[data-mark-id="m2:tool:c2"]')!
  check(Boolean(tool()), "tool hit target missing")
  tool().click()
  tool().focus()
  tool().dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }))
  check(
    document.querySelectorAll('[data-mark-id][aria-selected="true"]').length > 0,
    "keyboard selection lost",
  )
  tool().dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }))
  await wait(
    () =>
      document.querySelector('[data-mark-id="m2:tool:c2"]')?.getAttribute("aria-selected") ===
      "true",
  )
  await new Promise((resolve) => setTimeout(resolve, 50))
  const selectedX = toolTimeX()
  active = true
  host.changed(active)
  await wait(() => document.querySelectorAll(".lazers-trajectory-idle").length === 0)
  check(
    !document.querySelector<HTMLButtonElement>('[aria-label="Zoom out"]')!.disabled,
    "stream refresh reset zoom",
  )
  try {
    await wait(() => Math.abs(toolTimeX() - selectedX) < 1.5)
  } catch {
    throw new Error(JSON.stringify({ selectedX, after: measure() }))
  }
  active = false
  host.changed(active)
  await wait(() => document.querySelectorAll(".lazers-trajectory-idle").length === 1)
  document.querySelector<HTMLButtonElement>('[aria-label="Fit timeline to panel"]')?.click()
  parent.document.body.dataset.probe = JSON.stringify({ result: "pass", before, after: measure() })
}
run().catch((error) => {
  parent.document.body.dataset.probe = JSON.stringify({
    result: "fail",
    error: String(error),
    html: document.body.innerText,
  })
})
