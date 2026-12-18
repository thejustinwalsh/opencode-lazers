import { expect, test } from "bun:test"
import { createRequire } from "node:module"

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
  } finally {
    controller.abort()
    if (original === undefined) delete runtime.task
    else runtime.task = original
  }
})
