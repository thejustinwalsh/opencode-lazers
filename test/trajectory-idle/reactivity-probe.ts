import { strict as assert } from "node:assert"
import { createRoot, createSignal } from "solid-js"
import { preserveAxisViewport } from "../../src/trajectory-panel/axis-viewport.ts"
import { ORIGIN, MINUTE, fromMessages, idleMessages, panelData, timeline } from "./fixture.ts"

const data = panelData(fromMessages(idleMessages()))
const compressed = timeline(data)
data.idleCoverageReady = false
const unknown = timeline(data)
const selectedAt = ORIGIN + 9 * MINUTE
const fit = 360
let ranges = 0
let dispose!: () => void
let setLine!: (line: typeof compressed) => void
let setTask!: (id: string) => void
let view!: () => { zoom: number; scrollLeft: number }

createRoot((stop) => {
  dispose = stop
  const [line, writeLine] = createSignal(compressed)
  const [task, writeTask] = createSignal("one")
  const [viewport, writeView] = createSignal({
    zoom: 8,
    scrollLeft: (compressed.axis!.place(selectedAt - ORIGIN) / 100) * fit * 8 - 120,
  })
  setLine = writeLine
  setTask = writeTask
  view = viewport
  preserveAxisViewport({
    timeline: line,
    taskID: task,
    view: viewport,
    fitPx: () => fit,
    selectedAt: () => selectedAt,
    commit: writeView,
    range: (range) => {
      ranges++
      assert.ok(range && range.from <= selectedAt && range.to >= selectedAt)
    },
  })
})

assert.equal(ranges, 1)
setLine(unknown)
assert.equal(view().zoom, 8)
assert.ok(
  Math.abs((unknown.axis!.place(selectedAt - ORIGIN) / 100) * fit * 8 - view().scrollLeft - 120) <
    0.001,
)
setLine(compressed)
assert.ok(
  Math.abs(
    (compressed.axis!.place(selectedAt - ORIGIN) / 100) * fit * 8 - view().scrollLeft - 120,
  ) < 0.001,
)
setTask("two")
assert.equal(view().zoom, 8)
dispose()
console.log("reactive axis viewport: pass")
