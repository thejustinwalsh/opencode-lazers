import { expect, test } from "bun:test"
import { rpcStreamsTransport, type ChangedEvent, type StreamsRpc } from "./gui.ts"

test("closing a stream aborts its pending RPC without cancelling another stream", async () => {
  const parent = new AbortController()
  const signals = new Map<string, AbortSignal>()
  const closes: string[] = []
  const rpc = {
    open: ({ stream }: { stream: string }, { signal }: { signal: AbortSignal }) => {
      signals.set(stream, signal)
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      })
    },
    close: async ({ stream }: { stream: string }) => {
      closes.push(stream)
      return { closed: true }
    },
  } as unknown as StreamsRpc
  const transport = rpcStreamsTransport(() => rpc, parent.signal)
  const input = { source: "x", filter: {}, order: "id", window: 1 }
  const first = transport.open({ ...input, stream: "first" })
  const second = transport.open({ ...input, stream: "second" })
  void first.catch(() => {})
  void second.catch(() => {})
  try {
    await transport.close("first")
    expect(signals.get("first")?.aborted).toBe(true)
    expect(signals.get("second")?.aborted).toBe(false)
    expect(parent.signal.aborted).toBe(false)
    await expect(first).rejects.toThrow()
    expect(closes).toEqual(["first"])
  } finally {
    parent.abort()
    await transport.close("second")
    await Promise.allSettled([first, second])
  }
})

for (const operation of ["slide", "seek", "read", "touch"] as const) {
  test(`a late ${operation} after close starts no RPC and leaves no stream controller`, async () => {
    const calls: string[] = []
    const rpc = {
      open: async () => ({ seq: 1, data: "" }),
      slide: async () => (calls.push("slide"), { seq: 2, data: "" }),
      seek: async () => (calls.push("seek"), { seq: 2, data: "" }),
      read: async () => (calls.push("read"), { seq: 2, data: "" }),
      touch: async () => (calls.push("touch"), { alive: true }),
      close: async () => ({ closed: true }),
    } as unknown as StreamsRpc
    const native = globalThis.AbortController
    const controllers: WeakRef<AbortController>[] = []
    const parent = new native()
    const transport = rpcStreamsTransport(() => rpc, parent.signal)
    const input = { stream: "s", source: "x", filter: {}, order: "id", window: 1 }
    const run = () =>
      operation === "slide"
        ? transport.slide("s", 1)
        : operation === "seek"
          ? transport.seek("s", "head")
          : operation === "read"
            ? transport.read("s")
            : transport.touch("s")
    globalThis.AbortController = class extends native {
      constructor() {
        super()
        controllers.push(new WeakRef(this))
      }
    }
    try {
      await transport.open(input)
      await run()
      expect(calls).toEqual([operation])
      await transport.close("s")
      // Never a synchronous throw: callers attach their handlers to the returned promise.
      const late = await run().then(
        () => "served",
        () => "refused",
      )
      expect(late).toBe("refused")
      expect(calls).toEqual([operation])
      for (let round = 0; round < 10; round++) {
        await Bun.sleep(10)
        Bun.gc(true)
      }
      expect(controllers.length).toBe(1)
      expect(controllers.filter((ref) => ref.deref()).length).toBe(0)
      // The same transport and id remain usable.
      await transport.open(input)
      await run()
      expect(calls).toEqual([operation, operation])
    } finally {
      globalThis.AbortController = native
      parent.abort()
    }
  })
}

test("a stream closed while location readiness waits never starts an RPC", async () => {
  let admit!: (ready: boolean) => void
  let opens = 0
  const rpc = {
    open: async () => {
      opens++
      return { seq: 1, data: "" }
    },
    close: async () => ({ closed: false }),
  } as unknown as StreamsRpc
  const parent = new AbortController()
  const transport = rpcStreamsTransport(() => rpc, parent.signal, {
    ready: () =>
      new Promise<boolean>((resolve) => {
        admit = resolve
      }),
  })
  const pending = transport.open({
    stream: "late",
    source: "x",
    filter: {},
    order: "id",
    window: 1,
  })
  void pending.catch(() => {})
  await transport.close("late")
  admit(true)
  try {
    await expect(pending).rejects.toThrow()
    expect(opens).toBe(0)
  } finally {
    parent.abort()
  }
})

test("the last listener releases its subscription, and a new listener opens a fresh one", async () => {
  const parent = new AbortController()
  const signals: AbortSignal[] = []
  const finishes: number[] = []
  const rpc = {
    events: {
      subscribe: (_name: string, { signal }: { signal: AbortSignal }) => {
        signals.push(signal)
        const index = signals.length
        return (async function* () {
          try {
            yield { data: { stream: "s", seq: index } }
            await new Promise<void>((resolve) => {
              if (signal.aborted) resolve()
              else signal.addEventListener("abort", () => resolve(), { once: true })
            })
          } finally {
            finishes.push(index)
          }
        })()
      },
    },
  } as unknown as StreamsRpc
  const transport = rpcStreamsTransport(() => rpc, parent.signal)
  const seen: ChangedEvent[] = []
  const off = transport.onChanged((event) => seen.push(event))
  await Bun.sleep(10)
  off()
  expect(signals[0]?.aborted).toBe(true)
  const offAgain = transport.onChanged((event) => seen.push(event))
  await Bun.sleep(10)
  expect(signals).toHaveLength(2)
  expect(seen).toEqual([{ stream: "s", seq: 1 }, "resync", { stream: "s", seq: 2 }])
  expect(finishes).toEqual([1])
  expect(parent.signal.aborted).toBe(false)
  offAgain()
  await Bun.sleep(10)
  expect(finishes).toEqual([1, 2])
  parent.abort()
  transport.onChanged(() => {
    throw new Error("A closed transport must not notify a new listener")
  })
  expect(signals).toHaveLength(2)
})

test("the RPC transport forwards events, and resyncs only after a lost subscription", async () => {
  let subscriptions = 0
  const calls: unknown[] = []
  const rpc = {
    open: async (input: unknown) => (calls.push(["open", input]), { seq: 1, data: "" }),
    slide: async () => ({ seq: 2, data: "" }),
    seek: async () => ({ seq: 3, data: "" }),
    read: async () => ({ seq: 4, data: "" }),
    touch: async () => ({ alive: true }),
    close: async () => ({ closed: true }),
    events: {
      subscribe: () => {
        const n = ++subscriptions
        return (async function* () {
          yield { data: { stream: "s", seq: n } }
          if (n === 1) throw new Error("event stream lost")
          await new Promise(() => {})
        })()
      },
    },
  } as unknown as StreamsRpc
  const controller = new AbortController()
  const transport = rpcStreamsTransport(() => rpc, controller.signal, { resubscribeMs: 10 })
  const seen: ChangedEvent[] = []
  const off = transport.onChanged((event) => seen.push(event))
  for (let i = 0; i < 100 && seen.length < 4; i++) await Bun.sleep(10)
  expect(seen).toEqual([{ stream: "s", seq: 1 }, "disconnected", "resync", { stream: "s", seq: 2 }])
  await transport.open({ stream: "s", source: "x", filter: {}, order: "id", window: 1 })
  expect((await transport.read("s")).seq).toBe(4)
  off()
  controller.abort()
})

test("calls carry the location, and an unloaded location is never asked to open a stream", async () => {
  const seen: unknown[] = []
  const rpc = {
    open: async (_input: unknown, options: unknown) => (seen.push(options), { seq: 1, data: "" }),
    slide: async (_input: unknown, options: unknown) => (seen.push(options), { seq: 2, data: "" }),
    touch: async () => ({ alive: true }),
    close: async (_input: unknown, options: unknown) => (seen.push(options), { closed: true }),
    events: { subscribe: () => (async function* () {})() },
  } as unknown as StreamsRpc
  const controller = new AbortController()
  let loaded = false
  const transport = rpcStreamsTransport(() => rpc, controller.signal, {
    location: { directory: "/work/p" },
    ready: async () => loaded,
  })
  const input = { stream: "s", source: "x", filter: {}, order: "o", window: 1 }
  await expect(transport.open(input)).rejects.toThrow("not loaded")
  expect(seen).toEqual([])
  loaded = true
  await transport.open(input)
  await transport.slide("s", 1)
  await transport.close("s")
  expect(seen).toMatchObject([
    { location: { directory: "/work/p" } },
    { location: { directory: "/work/p" } },
    { location: { directory: "/work/p" } },
  ])
  controller.abort()
})
