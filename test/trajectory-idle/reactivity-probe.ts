import { strict as assert } from "node:assert"
import { createRoot, createSignal } from "solid-js"
import { preserveAxisViewport } from "../../src/trajectory-panel/axis-viewport.ts"
import { createStream, type ChangedEvent } from "../../src/streams/gui.ts"
import { frameSize, writeFrame } from "../../src/streams/frame.ts"
import { idleStreamsReady } from "../../src/trajectory-panel/idle-coverage.ts"
import { trajectoryTranscriptRef } from "../../src/trajectory-panel/streams.ts"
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

async function reconnectCoverage() {
  const columns = trajectoryTranscriptRef.columns
  const bytes = new Uint8Array(frameSize(columns, []))
  writeFrame(bytes.buffer, 0, columns, { revision: 0, count: 0, before: 0, after: 0 }, [])
  const frame = { seq: 1, data: Buffer.from(bytes).toString("base64") }
  const pending: ((value: typeof frame) => void)[] = []
  let emit!: (event: ChangedEvent) => void
  const { stream, stop } = createRoot((stop) => ({
    stop,
    stream: createStream(
      {
        open: async () => frame,
        read: () => new Promise((resolve) => pending.push(resolve)),
        close: async () => {},
        touch: async () => ({ alive: true }),
        slide: async () => frame,
        seek: async () => frame,
        onChanged: (handler) => {
          emit = handler
          return () => {}
        },
      },
      trajectoryTranscriptRef,
      () => ({
        filter: {
          projectDirectory: "/test",
          taskID: "t",
          sessionID: "s",
          scope: { kind: "project", sessionID: "owner" },
        },
        order: "transcript",
        window: 120,
      }),
    ),
  }))
  try {
    const breaks = () =>
      timeline({ ...data, idleCoverageReady: idleStreamsReady([stream]) }).breaks?.length
    await Bun.sleep(0)
    assert.equal(breaks(), 1)
    emit("disconnected")
    assert.ok(stream.loaded())
    assert.equal(breaks(), 0)
    emit("resync")
    assert.equal(breaks(), 0)
    emit("disconnected")
    pending.shift()!(frame)
    await Bun.sleep(0)
    assert.equal(breaks(), 0)
    emit("resync")
    pending.shift()!(frame)
    await Bun.sleep(0)
    assert.equal(breaks(), 1, "an unchanged frame confirms current coverage after resync")
  } finally {
    stop()
  }
}

await reconnectCoverage()
