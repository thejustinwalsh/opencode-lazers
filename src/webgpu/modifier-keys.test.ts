import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { Window } from "happy-dom"
import { modifierTracker } from "./modifier-keys.ts"

test("Solid owner cleanup removes keyboard listeners before the plugin signal aborts", () => {
  const dom = new Window()
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
  Object.defineProperty(globalThis, "window", { configurable: true, value: dom })
  Object.defineProperty(globalThis, "document", { configurable: true, value: dom.document })
  const owner = new AbortController()
  let calls = 0
  const root = createRoot((dispose) => {
    const tracker = modifierTracker(owner)
    tracker.onKeyDown(() => calls++)
    return { tracker, dispose }
  })
  try {
    dom.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Shift", shiftKey: true }))
    expect(calls).toBe(1)
    expect(root.tracker.shift()).toBe(true)
    root.dispose()
    expect(owner.signal.aborted).toBe(false)
    expect(root.tracker.shift()).toBe(false)
    dom.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Shift", shiftKey: true }))
    expect(calls).toBe(1)
  } finally {
    owner.abort()
    root.dispose()
    dom.happyDOM.close()
    for (const [name, descriptor] of [
      ["window", oldWindow],
      ["document", oldDocument],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})
