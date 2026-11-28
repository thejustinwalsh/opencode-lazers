import { expect, test } from "bun:test"
import { Stream } from "effect"
import { nativeEventSubscriptions } from "../../core/event-hub.ts"
import { acquireFoldProvider } from "./fold-provider.ts"

function events() {
  return { event: { subscribe: () => Stream.never } }
}

function source(value: number) {
  return {
    value,
    read() {
      return this.value
    },
  }
}

test("source and event providers rebind in both directions and release their contexts", () => {
  const key = `fold-provider-test:${crypto.randomUUID()}`
  const type = `fold-provider-test.${crypto.randomUUID()}`
  const first = acquireFoldProvider(key, { source: source(1), events: events(), location: "/one" })
  const second = acquireFoldProvider(key, {
    source: source(2),
    events: events(),
    location: "/two",
  })
  const sourceOnly = acquireFoldProvider(key, { source: source(3) })
  const firstListener = { event: () => {} }
  const secondListener = { event: () => {} }
  const membership = () => nativeEventSubscriptions().find((item) => item.types === type)

  first.bindEvents([type], firstListener)
  expect(membership()?.listeners).toBe(1)
  second.bindEvents([type], secondListener)
  expect(membership()?.listeners).toBe(1)
  expect(first.source.read()).toBe(3)

  sourceOnly.release()
  expect(second.source.read()).toBe(2)
  expect(membership()?.listeners).toBe(1)
  second.release()
  expect(first.source.read()).toBe(1)
  expect(membership()?.listeners).toBe(1)
  first.release()
  expect(membership()).toBeUndefined()
})
