import { expect, test } from "bun:test"
import { createRequire } from "node:module"
import { frameSize, writeFrame } from "../src/streams/frame.ts"
import { modelBenchmarkColumns } from "../src/streams/sources/models-ref.ts"

const require = createRequire(import.meta.url)

// Isolated native host stub: the real Rune callback runs after the current event batch.
// Closing a panel before that callback must not resurrect the stream.
test("retiring a native Radar lease fences queued stream changes", async () => {
  const calls: { method: string; input: Record<string, unknown> }[] = []
  const scheduled: (() => unknown)[] = []
  const controller = new AbortController()
  const runtime = globalThis as typeof globalThis & { task?: unknown }
  const original = runtime.task
  runtime.task = {
    signal: controller.signal,
    delay(seconds: number, callback: () => unknown) {
      if (seconds < 1) scheduled.push(callback)
    },
  }
  try {
    let changed: ((event: object) => void) | undefined
    const ctx = {
      services: {
        Server: {
          OnEvent: () => ({
            Connect: (callback: (event: object) => void) => {
              changed = callback
            },
          }),
          async RpcAsync(_namespace: string, method: string, input: Record<string, unknown>) {
            calls.push({ method, input })
            if (input.source === "models.benchmark") {
              const row = [
                1,
                "/fixture",
                2,
                0,
                "point",
                "Model",
                62.5,
                false,
                { price: { blended: 0.5 } },
              ]
              const frame = new ArrayBuffer(frameSize(modelBenchmarkColumns, [row]))
              writeFrame(
                frame,
                0,
                modelBenchmarkColumns,
                { revision: 1, count: 1, before: 0, after: 0 },
                [row],
              )
              return { ok: true, json: { output: { data: Buffer.from(frame).toString("base64") } } }
            }
            return {
              ok: true,
              json: { output: { seq: 1, data: Buffer.alloc(32).toString("base64") } },
            }
          },
        },
      },
    }
    const { createRadarStreamManager } = require("../desktop/rune/radar-streams.js")
    const streams = createRadarStreamManager(ctx)
    let updates = 0
    const request = {
      scope: { server: "local", directory: "/fixture" },
      source: "radar.sessions",
      filter: {},
      window: 40,
    }
    await streams.read(request, () => updates++)
    const stream = calls[0]!.input.stream
    changed?.({ serverId: "different", data: { stream } })
    expect(scheduled).toHaveLength(0)
    changed?.({ serverId: "local", data: { stream } })
    changed?.({ serverId: "local", data: { stream } })
    expect(scheduled).toHaveLength(1)
    streams.closeAll()
    await scheduled[0]!()
    expect(calls.map((call) => call.method)).toEqual(["open", "close"])
    expect(updates).toBe(0)

    const { columns } = require("../desktop/rune/models-sources.js")
    const models = createRadarStreamManager(ctx, { columns })
    const points = await models.read({ ...request, source: "models.benchmark", order: "chart" })
    expect(calls.at(-1)?.input.order).toBe("chart")
    expect(points).toEqual([
      {
        id: 1,
        project_directory: "/fixture",
        view_id: 2,
        ord: 0,
        kind: "point",
        label: "Model",
        score: 62.5,
        observed: false,
        detail: { price: { blended: 0.5 } },
      },
    ])
    models.closeAll()
  } finally {
    controller.abort()
    if (original === undefined) delete runtime.task
    else runtime.task = original
  }
})
