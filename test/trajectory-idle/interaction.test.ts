import { expect, test } from "bun:test"
import { buildAxis } from "../../src/trajectory-panel/axis.ts"
import { reanchorAxis, visibleTimeRange } from "../../src/trajectory-panel/axis-viewport.ts"
import { rulerLabels } from "../../src/trajectory-panel/panel-layout.ts"
import { buildTracks, nearestMark, neighborMark } from "../../src/trajectory-panel/tracks.ts"
import { zoomAbout } from "../../src/trajectory-panel/viewport.ts"
import { ORIGIN, MINUTE, fromMessages, idleMessages, panelData, timeline } from "./fixture.ts"

test("ruler, rails, tool/file hit targets, keyboard selection and zoom share one transform", () => {
  const data = panelData(fromMessages(idleMessages()))
  data.events.push({
    id: "file",
    kind: "tool",
    at: ORIGIN + 9 * MINUTE,
    completedAt: ORIGIN + 9 * MINUTE + 10_000,
    status: "completed",
    fileTargets: { coverage: "observed", operation: "edit", paths: ["src/a.ts"] },
  })
  const line = timeline(data)
  const tracks = buildTracks(line, data.events, new Map([["a", "running"]]))
  const tool = tracks.tools[0]!
  const axis = line.axis!
  expect(tool.left).toBe(axis.place(9 * MINUTE))
  expect(tracks.files[0]!.left).toBe(tool.left)
  expect(nearestMark(tracks.tools, tool.left + tool.width / 2, 1)?.id).toBe(tool.id)
  expect(neighborMark(tracks.tools, null, "Home")?.id).toBe(tool.id)
  for (const fit of [240, 1000]) {
    const labels = rulerLabels(line.ticks, line.breaks!, line.durationMs, fit, axis.place)
    for (const span of labels.breaks) {
      expect(span.left).toBeCloseTo(axis.place(span.startMs), 6)
      for (const tick of labels.ticks) {
        const distance =
          (Math.abs(axis.place(tick.elapsedMs) - span.left - span.width / 2) / 100) * fit
        expect(distance).toBeGreaterThan(
          (tick.label.length * 6.5 + span.label.length * 6.5 + 18) / 2,
        )
      }
    }
    const anchor = (axis.place(9 * MINUTE) / 100) * fit
    const view = zoomAbout({ zoom: 1, scrollLeft: 0 }, 4, anchor, fit, 10)
    const percent = ((view.scrollLeft + anchor) / (fit * view.zoom)) * 100
    expect(axis.elapsed(percent)).toBeCloseTo(9 * MINUTE, 6)
  }
})

test("inverse ranges follow compressed time rather than linear wall-clock fractions", () => {
  const line = timeline(panelData(fromMessages(idleMessages())))
  const pan = line.axis!.place(8 * MINUTE) / 100
  const range = visibleTimeRange(line, pan, 10)!
  expect(range.from).toBeCloseTo(ORIGIN + 8 * MINUTE, 3)
  expect(range.to).toBeCloseTo(ORIGIN + line.axis!.elapsed((pan + 0.1) * 100), 3)
  expect(range.from).not.toBeCloseTo(ORIGIN + pan * line.durationMs, 0)
})

test("paging, reconnect and selection preserve a visible selected Unix time at the same pixel", () => {
  const data = panelData(fromMessages(idleMessages()))
  const compressed = timeline(data)
  data.idleCoverageReady = false
  const unknown = timeline(data)
  const selected = ORIGIN + 9 * MINUTE
  const fit = 360
  const zoom = 8
  const anchor = 120
  let view = {
    zoom,
    scrollLeft: (compressed.axis!.place(selected - ORIGIN) / 100) * fit * zoom - anchor,
  }
  for (const [before, after] of [
    [compressed, unknown],
    [unknown, compressed],
  ] as const) {
    view = reanchorAxis(before, after, view, fit, selected)
    expect(view.zoom).toBe(zoom)
    expect((after.axis!.place(selected - ORIGIN) / 100) * fit * zoom - view.scrollLeft).toBeCloseTo(
      anchor,
      6,
    )
  }
})

test("axis normalization and inverse remain finite and monotonic on a large bounded span set", () => {
  const duration = 100_000_000
  const spans = Array.from({ length: 1000 }, (_, i) => ({
    startMs: i * 100_000,
    endMs: i * 100_000 + 80_000,
  }))
  const axis = buildAxis(duration, spans)
  expect(axis.idle).toHaveLength(1000)
  let previous = -1
  for (let i = 0; i <= 10_000; i++) {
    const at = (duration * i) / 10_000
    const placed = axis.place(at)
    expect(placed).toBeGreaterThan(previous)
    expect(axis.elapsed(placed)).toBeCloseTo(at, 4)
    previous = placed
  }
})

test("browser-conditioned reactive viewport probe", async () => {
  const child = Bun.spawn(
    ["bun", "--conditions=browser", "test/trajectory-idle/reactivity-probe.ts"],
    {
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  expect(stdout).toContain("reactive axis viewport: pass")
})
