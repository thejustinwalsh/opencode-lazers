import { expect, test } from "bun:test"
import { setupSessionTabsMain } from "./session-tabs-ipc.ts"

test("a closed Electron window releases its tab claims after its native properties become inaccessible", () => {
  let destroyed = false
  const window = {
    get id() {
      if (destroyed) throw new TypeError("Object has been destroyed")
      return 5
    },
  }
  const listeners = new Map<string, (value: typeof window) => void>()
  let handlers!: {
    claim(key: string, caller: { window: number }): boolean
    observe(keys: string[], caller: { window: number }): void
  }
  let wakes = 0
  setupSessionTabsMain({
    signal: new AbortController().signal,
    windows: {
      list: () => [window],
      get: (id: number) => (id === 5 ? window : undefined),
      on(event: string, listener: (value: typeof window) => void) {
        listeners.set(event, listener)
        return () => listeners.delete(event)
      },
    },
    provide(_token: unknown, methods: typeof handlers) {
      handlers = methods
      return { emit: () => wakes++, dispose() {} }
    },
  } as never)
  const key = "server\nsession"
  handlers.observe([key], { window: 5 })
  expect(handlers.claim(key, { window: 6 })).toBe(false)
  expect(handlers.claim("pending", { window: 5 })).toBe(true)
  destroyed = true
  listeners.get("close")!(window)
  expect(wakes).toBe(1)
  expect(handlers.claim(key, { window: 6 })).toBe(true)
  expect(handlers.claim("pending", { window: 6 })).toBe(true)
})
