import { describe, expect, test } from "bun:test"
import { frameSize, writeFrame } from "../../streams/frame.ts"
import type { StreamAnchorInput, StreamFrame } from "../../streams/contract.ts"
import type { StreamsTransport } from "../../streams/gui.ts"
import { PagedStreamReader } from "./paged-stream.ts"

const columns = { id: "text" } as const
const source = { name: "test.rows", columns }

function frame(ids: string[], after: number, anchor?: StreamAnchorInput): StreamFrame {
  const rows = ids.map((id) => [id])
  const buffer = new ArrayBuffer(frameSize(columns, rows))
  writeFrame(buffer, 0, columns, { count: rows.length, revision: 1, before: 0, after }, rows)
  return {
    seq: 1,
    data: Buffer.from(buffer).toString("base64"),
    ...(anchor ? { anchor } : {}),
  }
}

type Call = { op: string; stream: string; anchor?: StreamAnchorInput; delta?: number }

/** A server that holds two pages of rows and can forget (lapse) a stream's lease. */
function server() {
  const calls: Call[] = []
  const live = new Set<string>()
  const position = new Map<string, number>()
  const pages = [["a", "b"], ["c"]]
  let pendingOpen: (() => void) | undefined
  let holdOpen = false
  const transport: StreamsTransport = {
    async open(input) {
      calls.push({
        op: "open",
        stream: input.stream,
        ...(input.anchor ? { anchor: input.anchor } : {}),
      })
      if (holdOpen) await new Promise<void>((resolve) => (pendingOpen = resolve))
      live.add(input.stream)
      const at = input.anchor ? Number((input.anchor as { key: unknown[] }).key[0]) : 0
      position.set(input.stream, at)
      return frame(pages[at]!, pages.length - at - 1, { key: [at] } as never)
    },
    async slide(stream, delta) {
      calls.push({ op: "slide", stream, delta })
      if (!live.has(stream)) throw Object.assign(new Error("unknown"), { type: "unknown_stream" })
      const at = position.get(stream)! + 1
      position.set(stream, at)
      return frame(pages[at]!, pages.length - at - 1, { key: [at] } as never)
    },
    seek: () => Promise.reject(new Error("unused")),
    read: () => Promise.reject(new Error("unused")),
    touch: () => Promise.resolve({ alive: true }),
    async close(stream) {
      calls.push({ op: "close", stream })
      live.delete(stream)
    },
    onChanged: () => () => {},
  }
  return {
    transport,
    calls,
    live,
    lapse: () => live.clear(),
    hold: () => {
      holdOpen = true
    },
    release: () => pendingOpen?.(),
  }
}

describe("PagedStreamReader", () => {
  test("close cancels a pending open before waiting for its response", async () => {
    const host = server()
    let rejectOpen!: (error: Error) => void
    let closes = 0
    const reader = new PagedStreamReader(
      {
        ...host.transport,
        open: () =>
          new Promise((_resolve, reject) => {
            rejectOpen = reject
          }),
        async close() {
          closes++
          rejectOpen(new Error("open cancelled"))
        },
      },
      source,
      {},
      "created",
      2,
      new AbortController().signal,
    )
    const first = reader.next().catch((error: unknown) => error)
    const closing = reader.close()
    try {
      await Promise.resolve()
      expect(closes).toBeGreaterThan(0)
    } finally {
      rejectOpen(new Error("test cleanup"))
      await Promise.all([first, closing])
    }
  })

  test("a retained reader releases the encoded frame after decoding a page", async () => {
    let encoded: WeakRef<StreamFrame> | undefined
    const host = server()
    const reader = new PagedStreamReader(
      {
        ...host.transport,
        async open(input) {
          const result = await host.transport.open(input)
          encoded = new WeakRef(result)
          return result
        },
      },
      source,
      {},
      "created",
      2,
      new AbortController().signal,
    )
    try {
      expect((await reader.next()).rows.map((row) => row.id)).toEqual(["a", "b"])
      for (let round = 0; round < 10; round++) {
        await Bun.sleep(10)
        Bun.gc(true)
      }
      expect(encoded?.deref()).toBeUndefined()
      expect((await reader.next()).rows.map((row) => row.id)).toEqual(["c"])
    } finally {
      await reader.close()
    }
  })

  test("reopens at its last window when the server lease lapsed between pages", async () => {
    const host = server()
    const reader = new PagedStreamReader(
      host.transport,
      source,
      {},
      "created",
      2,
      new AbortController().signal,
    )
    expect((await reader.next()).rows.map((row) => row.id)).toEqual(["a", "b"])
    host.lapse()
    const page = await reader.next()
    expect(page.rows.map((row) => row.id)).toEqual(["c"])
    expect(page.hasMore).toBe(false)
    expect(host.calls.find((call) => call.op === "open" && call.anchor)?.anchor).toEqual({
      key: [0],
    } as never)
    await reader.close()
    expect(host.live.size).toBe(0)
  })

  test("closes a stream whose open was still in flight when the reader closed", async () => {
    const host = server()
    host.hold()
    const controller = new AbortController()
    const reader = new PagedStreamReader(
      host.transport,
      source,
      {},
      "created",
      2,
      controller.signal,
    )
    const first = reader.next().catch(() => undefined)
    await Promise.resolve()
    controller.abort()
    const closed = reader.close()
    host.release()
    await Promise.all([first, closed])
    expect(host.live.size).toBe(0)
    expect(host.calls.some((call) => call.op === "close")).toBe(true)
  })

  test("a lost open response still closes the server allocation without retaining the rejected promise", async () => {
    const host = server()
    const reader = new PagedStreamReader(
      {
        ...host.transport,
        async open(input) {
          await host.transport.open(input)
          throw new Error("response lost")
        },
      },
      source,
      {},
      "created",
      2,
      new AbortController().signal,
    )
    await expect(reader.next()).rejects.toThrow("response lost")
    expect(host.live.size).toBe(1)
    await reader.close()
    expect(host.live.size).toBe(0)
  })
})
