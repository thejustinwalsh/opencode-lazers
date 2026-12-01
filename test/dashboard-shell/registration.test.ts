import { expect, test } from "bun:test"
import { build } from "vite"
import solid from "vite-plugin-solid"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Window } from "happy-dom"
import { previewFlow } from "../../src/dashboard/preview.ts"
import { writeFrame } from "../../src/streams/frame.ts"
import type { StreamFrame } from "../../src/streams/contract.ts"

const dom = new Window()
const output = fileURLToPath(
  new URL("../../node_modules/.cache/dashboard-shell-test", import.meta.url),
)
await build({
  configFile: false,
  logLevel: "silent",
  resolve: { conditions: ["browser", "development", "module"] },
  plugins: [solid()],
  build: {
    outDir: output,
    emptyOutDir: true,
    minify: false,
    lib: {
      entry: fileURLToPath(new URL("./dom-entry.tsx", import.meta.url)),
      formats: ["es"],
      fileName: "entry",
    },
    rolldownOptions: { output: { codeSplitting: false } },
  },
})
function installDom() {
  const globals = { window: dom, document: dom.document }
  const previous = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  )
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  return () => {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
}

const restoreDom = installDom()
const { mountDashboard } = await (
  import(pathToFileURL(`${output}/entry.js`).href) as Promise<typeof import("./dom-entry.tsx")>
).finally(restoreDom)

function withDashboard(
  run: (fixture: ReturnType<typeof mountDashboard>, container: HTMLElement) => void,
) {
  const restore = installDom()
  const container = dom.document.createElement("div")
  dom.document.body.append(container)
  const fixture = mountDashboard(container as unknown as HTMLElement)
  try {
    run(fixture, container as unknown as HTMLElement)
  } finally {
    fixture.dispose()
    container.remove()
    restore()
  }
}

function probeConnection() {
  let respond!: (frame: StreamFrame) => void
  const pending = new Promise<StreamFrame>((resolve) => {
    respond = resolve
  })
  let streamID: string | undefined
  let openSignal: AbortSignal | undefined
  let eventSignal: AbortSignal | undefined
  const closed: string[] = []
  const client = {
    rpc: () => ({
      openOperator: (input: { stream: string }, { signal }: { signal: AbortSignal }) => {
        streamID = input.stream
        openSignal = signal
        return pending
      },
      close: async ({ stream }: { stream: string }) => {
        closed.push(stream)
        return { closed: true }
      },
      events: {
        async *subscribe(_: string, { signal }: { signal: AbortSignal }) {
          eventSignal = signal
          yield { data: { stream: "unrelated", seq: 1 } }
          if (!signal.aborted)
            await new Promise<void>((done) =>
              signal.addEventListener("abort", () => done(), { once: true }),
            )
        },
      },
    }),
  }
  return {
    client,
    get streamID() {
      return streamID
    },
    get openSignal() {
      return openSignal
    },
    get eventSignal() {
      return eventSignal
    },
    closed,
    reply(id: string) {
      const buffer = new ArrayBuffer(128)
      const length = writeFrame(
        buffer,
        0,
        { id: "text" },
        { revision: 1, count: 1, before: 0, after: 0 },
        [[id]],
      )
      respond({ seq: 1, data: Buffer.from(buffer, 0, length).toString("base64") })
    },
  }
}

test("Dashboard stream replacement retires the original lease and event subscription", async () => {
  const restore = installDom()
  const container = dom.document.createElement("div")
  dom.document.body.append(container)
  const fixture = mountDashboard(container as unknown as HTMLElement)
  const original = probeConnection()
  const replacement = probeConnection()
  fixture.replaceClient(original.client)
  const probe = fixture.openOperatorProbe()
  try {
    expect(original.streamID).toBeDefined()
    expect(original.eventSignal?.aborted).toBe(false)
    fixture.replaceClient(replacement.client)
    expect(original.openSignal?.aborted).toBe(true)
    expect(original.eventSignal?.aborted).toBe(true)
    expect(original.closed).toContain(original.streamID!)
    expect(replacement.streamID).toBeDefined()
    original.reply("obsolete")
    await Bun.sleep(0)
    expect(probe.stream.items()).toEqual([])
    expect(replacement.closed).toEqual([])
    replacement.reply("current")
    await Bun.sleep(0)
    expect(probe.stream.items().map((row) => row.id)).toEqual(["current"])
    expect(probe.stream.fresh()).toBe(true)
    probe.dispose()
    expect(replacement.closed).toContain(replacement.streamID!)
    expect(replacement.openSignal?.aborted).toBe(true)
    expect(replacement.eventSignal?.aborted).toBe(true)
  } finally {
    probe.dispose()
    fixture.dispose()
    container.remove()
    restore()
  }
})

function key(element: Element, value: string) {
  return element.dispatchEvent(
    new dom.KeyboardEvent("keydown", {
      key: value,
      bubbles: true,
      cancelable: true,
    }) as unknown as Event,
  )
}

test("global launchers share one mounted dialog and reopen after Escape and header close", () => {
  withDashboard((fixture, container) => {
    expect(fixture.command.section).toBe("general")
    expect(fixture.command.slash).toBeUndefined()
    fixture.titlebar.run!()
    fixture.command.run()
    fixture.show()
    fixture.command.run()
    expect(fixture.counts.opens).toBe(1)
    const dialog = () => container.querySelector('[role="dialog"]')
    expect(dialog()?.getAttribute("aria-label")).toBe("LAZERS Dashboard")
    expect(dialog()?.closest("[data-size]")?.getAttribute("data-size")).toBe("x-large")
    expect(dialog()?.textContent).toContain("Sample data")
    const task = () =>
      container.querySelector<HTMLButtonElement>(".lazers-dashboard-list button:nth-child(2)")!
    expect(container.querySelector(".lazers-details-body")).toBeNull()
    task().click()
    expect(task().getAttribute("aria-pressed")).toBe("true")
    expect(container.querySelector(".lazers-details-body")?.textContent).toContain(
      "Example task waiting for review.",
    )
    const flow = () => container.querySelector(".lazers-radar-flow-session")!
    key(flow(), "Enter")
    expect(flow().getAttribute("aria-pressed")).toBe("true")
    container.querySelector<HTMLButtonElement>(".lazers-details-chevron")!.click()
    key(task(), "Escape")
    expect(dialog()).toBeNull()

    fixture.command.run()
    fixture.show()
    expect(task().getAttribute("aria-pressed")).toBe("true")
    expect(flow().getAttribute("aria-pressed")).toBe("true")
    expect(container.querySelector(".lazers-details-body")).toBeNull()
    task().click()
    expect(container.querySelector(".lazers-details-body")).not.toBeNull()
    dialog()!.querySelector<HTMLButtonElement>("button")!.click()
    expect(dialog()).toBeNull()
    fixture.titlebar.run!()
    fixture.show()
    expect(dialog()).not.toBeNull()
    fixture.dispose()
    expect(dialog()).toBeNull()
    fixture.titlebar.run!()
    expect(fixture.counts).toEqual({ opens: 3, closes: 3 })
  })
})

test("the rendered split tracks repeated input, cancels capture, and persists on reopen", () => {
  withDashboard((fixture, container) => {
    fixture.command.run()
    fixture.show()
    const divider = () => container.querySelector<HTMLElement>(".lazers-dashboard-divider")!
    const grid = () => container.querySelector<HTMLElement>(".lazers-dashboard-split")!
    const value = () => divider().getAttribute("aria-valuenow")
    expect(value()).toBe("55")
    expect(key(divider(), "ArrowRight")).toBe(false)
    key(divider(), "ArrowRight")
    expect(value()).toBe("65")
    key(divider(), "ArrowLeft")
    expect(value()).toBe("60")
    key(divider(), "Home")
    key(divider(), "ArrowLeft")
    expect(value()).toBe("25")
    key(divider(), "End")
    expect(value()).toBe("75")

    // Supply geometry only for event math, not as evidence of CSS sizing.
    grid().getBoundingClientRect = () => ({ left: 20, width: 800 }) as DOMRect
    divider().getBoundingClientRect = () => ({ left: 620 }) as DOMRect
    let capture: number | undefined
    divider().setPointerCapture = (id) => {
      capture = id
    }
    divider().hasPointerCapture = (id) => capture === id
    divider().releasePointerCapture = () => {
      capture = undefined
    }
    const pointer = (type: string, x: number, pointerId = 1) =>
      divider().dispatchEvent(
        new dom.PointerEvent(type, {
          bubbles: true,
          button: 0,
          clientX: x,
          pointerId,
        }) as unknown as Event,
      )
    pointer("pointerdown", 624)
    pointer("pointermove", 624)
    expect(value()).toBe("75")
    pointer("pointermove", 424)
    expect(value()).toBe("50")
    pointer("pointermove", 264)
    expect(value()).toBe("30")
    expect(grid().style.getPropertyValue("--dashboard-split")).toBe("30%")
    pointer("pointermove", 800, 2)
    expect(value()).toBe("30")
    pointer("pointercancel", 264)
    expect(capture).toBeUndefined()
    pointer("pointermove", 800)
    expect(value()).toBe("30")

    pointer("pointerdown", 264)
    pointer("pointerup", 264)
    expect(capture).toBeUndefined()
    pointer("pointerdown", 264)
    capture = undefined
    pointer("lostpointercapture", 264)
    pointer("pointermove", 800)
    expect(value()).toBe("30")
    pointer("pointerdown", 264)
    expect(divider().hasPointerCapture(1)).toBe(true)
    key(divider(), "Escape")
    expect(capture).toBeUndefined()
    fixture.command.run()
    fixture.show()
    expect(value()).toBe("30")
  })
})

test("the splitter follows the pointer and arrow keys in a right-to-left window", () => {
  withDashboard((fixture, container) => {
    container.style.direction = "rtl"
    fixture.command.run()
    fixture.show()
    const grid = container.querySelector<HTMLElement>(".lazers-dashboard-split")!
    const divider = container.querySelector<HTMLElement>(".lazers-dashboard-divider")!
    const value = () => divider.getAttribute("aria-valuenow")
    grid.getBoundingClientRect = () => ({ left: 20, right: 820, width: 800 }) as DOMRect
    // Grid columns start from the right: 55% of 800 puts the divider's right edge at 380.
    divider.getBoundingClientRect = () => ({ left: 372, right: 380 }) as DOMRect
    divider.setPointerCapture = () => {}
    divider.hasPointerCapture = () => false
    const pointer = (type: string, clientX: number) =>
      divider.dispatchEvent(
        new dom.PointerEvent(type, {
          button: 0,
          clientX,
          pointerId: 1,
        }) as unknown as Event,
      )
    pointer("pointerdown", 374)
    pointer("pointermove", 374)
    expect(value()).toBe("55")
    pointer("pointermove", 294)
    expect(value()).toBe("65")
    pointer("pointerup", 294)
    key(divider, "ArrowLeft")
    expect(value()).toBe("70")
    key(divider, "ArrowRight")
    expect(value()).toBe("65")
    key(divider, "Home")
    expect(value()).toBe("25")
    key(divider, "End")
    expect(value()).toBe("75")
  })
})

test("disposal cancels a dialog before the host mounts it", () => {
  withDashboard((fixture, container) => {
    fixture.command.run()
    fixture.dispose()
    fixture.show()
    expect(container.childElementCount).toBe(0)
    expect(fixture.counts).toEqual({ opens: 1, closes: 1 })
  })
})

test("preview flows connect existing sample nodes", () => {
  expect(previewFlow.edges.length).toBeGreaterThan(0)
  for (const edge of previewFlow.edges) {
    expect(previewFlow.sessions.some((session) => session.sessionID === edge.sessionID)).toBe(true)
    expect(previewFlow.destinations.some((destination) => destination.id === edge.destID)).toBe(
      true,
    )
  }
})
