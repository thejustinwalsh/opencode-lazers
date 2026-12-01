import assert from "node:assert/strict"
import { Window } from "happy-dom"

const dom = new Window()
const document = dom.document
const frames = new Map<number, FrameRequestCallback>()
let nextFrame = 0
let fontSize = "16px"
let lineHeight = "24px"
const loads: string[] = []
let finishLoad: (() => void) | undefined
let delayLoad = false
const context = {
  font: "",
  measureText(text: string) {
    const size = Number.parseFloat(this.font.match(/[\d.]+px/)?.[0] ?? "16")
    return { width: (text.length * size) / 2, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 0 }
  },
}
Object.defineProperty(dom.HTMLCanvasElement.prototype, "getContext", { value: () => context })
Object.defineProperty(document, "fonts", {
  value: {
    async load(font: string) {
      loads.push(font)
      if (delayLoad)
        await new Promise<void>((resolve) => {
          finishLoad = resolve
        })
      return []
    },
    check: () => true,
  },
})
Object.assign(globalThis, {
  window: dom,
  document,
  getComputedStyle: () => ({ fontWeight: "500", fontSize, lineHeight }),
  ResizeObserver: class {
    observe() {}
    disconnect() {}
  },
  requestAnimationFrame(callback: FrameRequestCallback) {
    const id = ++nextFrame
    frames.set(id, callback)
    return id
  },
  cancelAnimationFrame(id: number) {
    frames.delete(id)
  },
})
const { enhanceLede } = await import("../src/lib/lede.ts")
const box = document.createElement("div")
const source = document.createElement("p")
const lines = document.createElement("div")
const catFrame = document.createElement("div")
source.textContent = "One two three four five six seven eight nine ten eleven twelve."
box.append(source, lines)
document.body.append(box, catFrame)
Object.assign(box, { getBoundingClientRect: () => ({ left: 0, top: 0, width: 260 }) })
Object.assign(catFrame, {
  getBoundingClientRect: () => ({ left: -1000, top: -1000, width: 10, height: 10 }),
})
const parts = { box, source, lines, catFrame } as unknown as Parameters<typeof enhanceLede>[0]
const tick = () => Bun.sleep(0)
async function resize() {
  dom.dispatchEvent(new dom.Event("resize"))
  const callbacks = [...frames.values()]
  frames.clear()
  for (const callback of callbacks) callback(0)
  await tick()
}
const dispose = await enhanceLede(parts)
assert.equal(loads.length, 1)
assert.equal(source.style.clipPath, "inset(50%)")
const firstLine = lines.firstElementChild!.textContent!.length
await resize()
assert.equal(loads.length, 1, "geometry-only updates reuse prepared metrics")
fontSize = "24px"
lineHeight = "36px"
await resize()
assert.equal(loads.length, 2)
assert.ok(lines.firstElementChild!.textContent!.length < firstLine, "new font widths reflow text")
assert.equal((lines.children[1] as unknown as HTMLElement).style.top, "36px")
lineHeight = "40px"
await resize()
assert.equal(loads.length, 2, "line-height changes do not require font preparation")
assert.equal((lines.children[1] as unknown as HTMLElement).style.top, "40px")

// A stale font completion must not overwrite a newer resize.
delayLoad = true
fontSize = "28px"
await resize()
fontSize = "24px"
await resize()
const current = lines.innerHTML
finishLoad!()
await tick()
assert.equal(lines.innerHTML, current)

// Neither late fonts nor queued animation frames may write after cleanup.
fontSize = "32px"
await resize()
dispose()
finishLoad!()
await tick()
assert.equal(lines.innerHTML, current)
await resize()
assert.equal(frames.size, 0)
assert.equal(lines.innerHTML, current)

// Unmount during initial font readiness also cancels the first render.
lines.replaceChildren()
const controller = new AbortController()
const pending = enhanceLede(parts, controller.signal)
controller.abort()
finishLoad!()
await pending
assert.equal(lines.childElementCount, 0)
await dom.happyDOM.close()
