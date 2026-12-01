import { afterAll, beforeAll, expect, test } from "bun:test"
import { Window } from "happy-dom"
import solid from "vite-plugin-solid"
import { build } from "vite"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createStreamsService, type StreamsService } from "../../src/streams/rpc.ts"
import type { ChangedEvent, StreamsTransport } from "../../src/streams/gui.ts"
import type { StreamFrame } from "../../src/streams/contract.ts"
import { STREAM_LEASE_MS } from "../../src/streams/contract.ts"
import { seedItems, testPool, type SeededDatabase } from "../../src/streams/test-harness.ts"
import type { ReaderPool } from "../../src/streams/pool.ts"

const dom = new Window({ url: "https://streams.localhost" })
const globals = [
  "window",
  "document",
  "Node",
  "Element",
  "HTMLElement",
  "Document",
  "DocumentFragment",
  "Text",
  "Event",
  "MouseEvent",
  "navigator",
  "requestAnimationFrame",
] as const
const previous = new Map<string, PropertyDescriptor | undefined>()
let mount!: typeof import("./dom-entry.tsx").harness
let mountPicker!: typeof import("./dom-entry.tsx").integrationPickerHarness
let seeded: SeededDatabase
let pool: ReaderPool

beforeAll(async () => {
  seeded = seedItems(500)
  pool = testPool(seeded.path)
  for (const name of globals) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: name === "requestAnimationFrame" ? dom.requestAnimationFrame.bind(dom) : dom[name],
    })
  }
  const outDir = fileURLToPath(new URL("../../node_modules/.cache/streams-dom", import.meta.url))
  await build({
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser", "development", "module"] },
    plugins: [solid()],
    build: {
      outDir,
      emptyOutDir: true,
      minify: false,
      lib: {
        entry: fileURLToPath(new URL("./dom-entry.tsx", import.meta.url)),
        formats: ["es"],
        fileName: "streams-dom",
      },
      rolldownOptions: { output: { codeSplitting: false } },
    },
  })
  const entry = (await import(
    pathToFileURL(`${outDir}/streams-dom.js`).href
  )) as typeof import("./dom-entry.tsx")
  mount = entry.harness
  mountPicker = entry.integrationPickerHarness
}, 120_000)
afterAll(async () => {
  for (const [name, descriptor] of previous)
    descriptor
      ? Object.defineProperty(globalThis, name, descriptor)
      : delete (globalThis as never as Record<string, unknown>)[name]
  await pool.close()
  seeded.close()
})

const tick = async () => {
  for (let i = 0; i < 5; i++) await Bun.sleep(5)
}
const until = async (condition: () => boolean) => {
  for (let i = 0; i < 200 && !condition(); i++) await Bun.sleep(10)
}

/** The server service behind an in-process transport, counting what the GUI asks of it. */
function wire(service: StreamsService) {
  const calls: string[] = []
  const listeners = new Set<(event: never) => void>()
  const transport: StreamsTransport = {
    open: async (input) => (calls.push("open"), service.open(input as never)),
    slide: async (stream, delta) => (
      calls.push(`slide ${delta}`),
      service.slide({ stream, delta })
    ),
    seek: async (stream, anchor) => (calls.push("seek"), service.seek({ stream, anchor })),
    read: async (stream) => (calls.push("read"), service.read({ stream })),
    touch: async (stream) => service.touch({ stream }),
    close: async (stream) => (calls.push("close"), void service.close({ stream })),
    onChanged: (listener) => (
      listeners.add(listener as never),
      () => void listeners.delete(listener as never)
    ),
  }
  return {
    transport,
    calls,
    emit: (event: ChangedEvent) => {
      for (const listener of listeners) listener(event as never)
    },
  }
}

const open = async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const service = createStreamsService({ pool, changed: () => {} })
  const { transport, calls } = wire(service)
  const api = mount(root as never, transport, { filter: {}, order: "id", window: 100 })
  await until(() => root.querySelectorAll("li").length > 0)
  return { root, service, calls, api }
}
const titles = (root: Element) => [...root.querySelectorAll("li")].map((li) => li.textContent)

test("keyboard navigation advances a bounded picker across three windows", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const service = createStreamsService({ pool, changed: () => {} })
  const { transport, calls } = wire(service)
  const api = mountPicker(root as never, transport)
  await until(() => api.stream().loaded())
  const select = root.querySelector("select")!
  for (const expected of ["item 5 é", "item 9 é"]) {
    select.selectedIndex = select.options.length - 1
    select.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))
    await until(() => select.options[0]?.textContent === expected)
    expect(select.options[0]?.textContent).toBe(expected)
    expect(select.options.length).toBe(5)
  }
  expect(calls.filter((call) => call === "slide 4")).toHaveLength(2)
  api.dispose()
  await tick()
  expect(service.size).toBe(0)
})

test("a window of 100 renders 50 visible rows, and scrolling by 25 calls slide(25) once", async () => {
  const { root, calls, api, service } = await open()
  expect(titles(root).length).toBe(50)
  expect(titles(root)[0]).toBe("item 1 é")
  expect(root.querySelector('[aria-label="range"]')!.textContent).toBe("0/100/400")
  ;[...root.querySelectorAll("button")]
    .find((b) => b.textContent === "scroll")!
    .dispatchEvent(new dom.MouseEvent("click", { bubbles: true }))
  await until(() => titles(root)[0] === "item 26 é")
  expect(calls.filter((c) => c.startsWith("slide"))).toEqual(["slide 25"])
  expect(titles(root)[49]).toBe("item 75 é")
  expect(root.querySelector('[aria-label="range"]')!.textContent).toBe("25/100/375")
  api.dispose()
  await tick()
  expect(service.size).toBe(0)
})

test("changing the options reopens the stream and closes the old one; cleanup closes the last", async () => {
  const { root, calls, api, service } = await open()
  api.setOptions({ filter: { group: "g1" }, order: "newest", window: 20 })
  await until(() => titles(root)[0] !== "item 1 é")
  expect(calls.filter((c) => c === "open").length).toBe(2)
  expect(calls).toContain("close")
  expect(service.size).toBe(1)
  expect(titles(root).length).toBe(20)
  expect(titles(root)[0]).toBe("item 499 é")
  api.dispose()
  await tick()
  expect(service.size).toBe(0)
})

test("disposing a retained GUI stream clears decoded rows and ignores late frames", async () => {
  const harness = await recoveryHarness()
  const stream = harness.api.stream()
  expect(stream.items().length).toBeGreaterThan(0)
  const reply = Promise.withResolvers<StreamFrame>()
  harness.delayReads(() => reply.promise)
  harness.emit("resync")
  harness.dispose()
  expect(stream.items()).toEqual([])
  expect(stream.loaded()).toBe(false)
  reply.resolve({ seq: 1000, data: "" })
  await tick()
  expect(stream.items()).toEqual([])
  expect(stream.error()).toBeUndefined()
})

test("readWindow reads one window and closes its stream", async () => {
  const service = createStreamsService({ pool, changed: () => {} })
  const { transport, calls } = wire(service)
  const { readWindow } = await import("../../src/streams/gui.ts")
  const { sourceRef } = await import("../../src/streams/source.ts")
  const { itemColumns } = await import("../../src/streams/test-source.ts")
  const rows = await readWindow(
    transport,
    sourceRef({ name: "test.items", columns: itemColumns }),
    {
      filter: {},
      order: "id",
      window: 7,
    },
  )
  expect(rows).toHaveLength(7)
  expect(rows[0]!.title).toBe("item 1 é")
  expect(calls).toEqual(["open", "close"])
  expect(service.size).toBe(0)
})

/** Real reader and RPC frames, with only delivery delays and service loss injected. */
async function recoveryHarness(anchor: "head" | "tail" = "head") {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const service = createStreamsService({ pool, changed: () => {} })
  const wired = wire(service)
  let streamID = ""
  let opens = 0
  let read: StreamsTransport["read"] = async (stream) => {
    try {
      return await service.read({ stream })
    } catch (error) {
      if (error instanceof Error && error.name === "UnknownStreamError")
        throw { type: "unknown_stream", stream }
      throw error
    }
  }
  const normalRead = read
  const transport: StreamsTransport = {
    ...wired.transport,
    open: async (input) => {
      streamID = input.stream
      opens++
      return wired.transport.open(input)
    },
    read: (stream) => read(stream),
  }
  const api = mount(root as never, transport, { filter: {}, order: "id", window: 60, anchor })
  await until(() => api.stream().loaded())
  return {
    api,
    service,
    emit: wired.emit,
    opens: () => opens,
    first: () => Number(api.stream().items()[0]?.id),
    last: () => Number(api.stream().items().at(-1)?.id),
    lose: () => service.close({ stream: streamID }),
    delayReads: (handler: typeof read) => (read = handler),
    normalRead,
    dispose: () => {
      api.dispose()
      service.dispose()
      root.remove()
    },
  }
}

test("an initially unavailable RPC reopens on resync without duplicating an in-flight retry", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const service = createStreamsService({ pool, changed: () => {} })
  const wired = wire(service)
  const retry = Promise.withResolvers<void>()
  const refreshing = Promise.withResolvers<void>()
  let opens = 0
  const transport: StreamsTransport = {
    ...wired.transport,
    open: async (input) => {
      opens++
      if (opens === 1) throw new Error("RPC is unavailable: lazers.streams")
      await retry.promise
      return wired.transport.open(input)
    },
    read: async (stream) => {
      await refreshing.promise
      return wired.transport.read(stream)
    },
  }
  const api = mount(root as never, transport, {
    filter: {},
    order: "id",
    window: 60,
    anchor: "tail",
  })
  try {
    await until(() => Boolean(api.stream().error()))
    const initialError = api.stream().error()
    expect(initialError?.message).toContain("RPC is unavailable")
    wired.emit("resync")
    wired.emit("resync")
    await tick()
    expect(opens).toBe(2)
    retry.resolve()
    await until(() => api.stream().loaded())
    expect(api.stream().loaded()).toBe(true)
    expect(api.stream().fresh()).toBe(false)
    expect(api.stream().error()).toBe(initialError)

    refreshing.resolve()
    await until(() => api.stream().fresh() && api.stream().error() === undefined)
    expect(api.stream().fresh()).toBe(true)
    expect(api.stream().error()).toBeUndefined()
    expect(opens).toBe(2)
    expect(Number(api.stream().items()[0]?.id)).toBe(441)
    expect(Number(api.stream().items().at(-1)?.id)).toBe(500)
    expect(service.size).toBe(1)
  } finally {
    retry.resolve()
    refreshing.resolve()
    api.dispose()
    service.dispose()
    root.remove()
  }
})

test("resync and reconnect during an initial open share it and wait for a current-token read", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const service = createStreamsService({ pool, changed: () => {} })
  const wired = wire(service)
  const opening = Promise.withResolvers<void>()
  const refreshing = Promise.withResolvers<void>()
  let opens = 0
  let reads = 0
  const transport: StreamsTransport = {
    ...wired.transport,
    open: async (input) => {
      opens++
      await opening.promise
      return wired.transport.open(input)
    },
    read: async (stream) => {
      reads++
      await refreshing.promise
      return wired.transport.read(stream)
    },
  }
  const api = mount(root as never, transport, {
    filter: {},
    order: "id",
    window: 60,
    anchor: "tail",
  })
  try {
    await until(() => opens === 1)
    wired.emit("resync")
    wired.emit("disconnected")
    wired.emit("resync")
    wired.emit("resync")
    await tick()
    expect(opens).toBe(1)

    opening.resolve()
    await until(() => api.stream().loaded() && reads === 1)
    expect(api.stream().fresh()).toBe(false)
    expect(Number(api.stream().items()[0]?.id)).toBe(441)
    expect(Number(api.stream().items().at(-1)?.id)).toBe(500)
    expect(service.size).toBe(1)

    refreshing.resolve()
    await until(() => api.stream().fresh())
    expect(api.stream().loaded()).toBe(true)
    expect(api.stream().fresh()).toBe(true)
    expect(api.stream().error()).toBeUndefined()
    expect(opens).toBe(1)
    expect(service.size).toBe(1)
  } finally {
    opening.resolve()
    refreshing.resolve()
    api.dispose()
    service.dispose()
    root.remove()
  }
})

test("the existing lease check recovers an initial open when no resync arrives", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const service = createStreamsService({ pool, changed: () => {} })
  const wired = wire(service)
  let opens = 0
  const transport: StreamsTransport = {
    ...wired.transport,
    open: async (input) => {
      if (++opens === 1) throw new Error("RPC is unavailable: lazers.streams")
      return wired.transport.open(input)
    },
  }
  const api = mount(root as never, transport, { filter: {}, order: "id", window: 60 })
  try {
    await until(() => Boolean(api.stream().error()))
    expect(opens).toBe(1)
    await Bun.sleep(STREAM_LEASE_MS / 3)
    await until(() => api.stream().loaded())
    expect(opens).toBe(2)
    expect(api.stream().loaded()).toBe(true)
    expect(api.stream().error()).toBeUndefined()
    expect(Number(api.stream().items()[0]?.id)).toBe(1)
  } finally {
    api.dispose()
    service.dispose()
    root.remove()
  }
})

test("a lost GUI stream resumes its current window rather than its opening position", async () => {
  const h = await recoveryHarness()
  try {
    h.api.stream().slide(25)
    await until(() => h.first() === 26)
    expect(h.first()).toBe(26)
    h.lose()
    h.emit("resync")
    await until(() => h.opens() === 2 && h.api.stream().loaded())
    await tick()
    expect(h.first()).toBe(26)
  } finally {
    h.dispose()
  }
})

test("a response from before recovery cannot replace the reopened window", async () => {
  const h = await recoveryHarness()
  const delayed = Promise.withResolvers<StreamFrame>()
  try {
    for (const first of [26, 51, 76]) {
      h.api.stream().slide(25)
      await until(() => h.first() === first)
      expect(h.first()).toBe(first)
    }
    let oldFrame: StreamFrame | undefined
    h.delayReads(async (stream) => {
      oldFrame = await h.normalRead(stream)
      return delayed.promise
    })
    h.emit("resync")
    await until(() => oldFrame !== undefined)
    h.delayReads(h.normalRead)
    h.lose()
    h.emit("resync")
    await until(() => h.opens() === 2)
    await tick()
    h.api.stream().seek({ key: [300], place: "start" })
    await until(() => h.first() === 300)
    expect(h.first()).toBe(300)
    delayed.resolve(oldFrame!)
    await tick()
    expect(h.first()).toBe(300)
    h.api.stream().slide(-25)
    await until(() => h.first() === 275)
    expect(h.first()).toBe(275)
  } finally {
    delayed.resolve({ seq: 0, data: "" })
    h.dispose()
  }
})

test("simultaneous lost-stream replies share one reopen", async () => {
  const h = await recoveryHarness()
  const lost = Promise.withResolvers<void>()
  let reads = 0
  try {
    h.delayReads(async (stream) => {
      reads++
      await lost.promise
      throw { type: "unknown_stream", stream }
    })
    h.lose()
    h.emit("resync")
    h.emit("resync")
    await until(() => reads > 0)
    expect(reads).toBeGreaterThan(0)
    h.delayReads(h.normalRead)
    lost.resolve()
    await until(() => h.opens() >= 2)
    await tick()
    expect(h.opens()).toBe(2)
  } finally {
    lost.resolve()
    h.dispose()
  }
})

test("a delayed response or failure from retired openings cannot change or reopen the successor", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const service = createStreamsService({ pool, changed: () => {} })
  const wired = wire(service)
  const releaseFirst = Promise.withResolvers<void>()
  const releaseThirdFailure = Promise.withResolvers<void>()
  let opens = 0
  const transport: StreamsTransport = {
    ...wired.transport,
    open: async (input) => {
      const attempt = ++opens
      if (attempt === 1) {
        await releaseFirst.promise
        return wired.transport.open(input)
      }
      if (attempt === 3) {
        await releaseThirdFailure.promise
        throw { type: "unknown_stream", stream: input.stream }
      }
      return wired.transport.open(input)
    },
  }
  const api = mount(root as never, transport, { filter: {}, order: "id", window: 60 })
  try {
    await until(() => opens === 1)
    api.setOptions({ filter: { group: "g1" }, order: "newest", window: 20 })
    await until(
      () => opens === 2 && api.stream().loaded() && Number(api.stream().items()[0]?.id) === 499,
    )
    releaseFirst.resolve()
    await tick()
    expect(Number(api.stream().items()[0]?.id)).toBe(499)
    expect(opens).toBe(2)
    expect(service.size).toBe(1)

    api.setOptions({ filter: { group: "g0" }, order: "newest", window: 20 })
    await until(() => opens === 3)
    api.setOptions({ filter: { group: "g1" }, order: "newest", window: 20 })
    await until(() => opens === 4 && api.stream().loaded())
    expect(Number(api.stream().items()[0]?.id)).toBe(499)
    releaseThirdFailure.resolve()
    await tick()
    expect(opens).toBe(4)
    expect(Number(api.stream().items()[0]?.id)).toBe(499)
    expect(service.size).toBe(1)
  } finally {
    releaseFirst.resolve()
    releaseThirdFailure.resolve()
    api.dispose()
    service.dispose()
    root.remove()
  }
})

test("tail following survives recovery and a later append", async () => {
  const h = await recoveryHarness("tail")
  try {
    expect(h.first()).toBe(441)
    h.lose()
    h.emit("resync")
    await until(() => h.opens() === 2 && h.api.stream().loaded())
    await tick()
    expect(h.first()).toBe(441)

    seeded.db.query("INSERT INTO items VALUES(501,'g0',1,1,'tail item','{}',1,'body of 501')").run()
    pool.revision(9)
    await tick()
    h.emit("resync")
    await until(() => h.first() === 442 && h.last() === 501)
    expect(h.first()).toBe(442)
    expect(h.last()).toBe(501)
  } finally {
    h.dispose()
  }
})
