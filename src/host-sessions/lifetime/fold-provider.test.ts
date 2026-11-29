import { expect, test } from "bun:test"
import { Cause, Effect, Queue, Stream } from "effect"
import { nativeEventSubscriptions } from "../../core/event-hub.ts"
import { acquireFoldProvider } from "./fold-provider.ts"

const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))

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

test("events after the event provider is released arrive through the survivor", async () => {
  const key = `fold-provider-handover:${crypto.randomUUID()}`
  const type = `fold-provider-handover.${crypto.randomUUID()}`
  const firstQueue = Effect.runSync(Queue.unbounded<unknown, Cause.Done>())
  const secondQueue = Effect.runSync(Queue.unbounded<unknown, Cause.Done>())
  const firstEvents = { event: { subscribe: () => Stream.fromQueue(firstQueue) } }
  const secondEvents = { event: { subscribe: () => Stream.fromQueue(secondQueue) } }
  const first = acquireFoldProvider(key, {
    source: source(1),
    events: firstEvents,
    location: "/old-generation",
  })
  const second = acquireFoldProvider(key, {
    source: source(2),
    events: secondEvents,
    location: "/new-generation",
  })
  const firstHeard: unknown[] = []
  const secondHeard: unknown[] = []
  const membership = () => nativeEventSubscriptions().find((item) => item.types === type)

  first.bindEvents([type], { event: (event) => firstHeard.push(event) })
  second.bindEvents([type], { event: (event) => secondHeard.push(event) })
  await tick()
  // One pool, one hub membership, one live subscription.
  expect(membership()).toMatchObject({ listeners: 1, subscriptions: 1 })

  // The old generation leaves: the survivor keeps the one subscription and
  // the pool's current listener hears what follows through it.
  first.release()
  await tick()
  expect(membership()).toMatchObject({ listeners: 1, subscriptions: 1 })
  await Effect.runPromise(Queue.offer(secondQueue, { id: "evt_after_release" }))
  await tick()
  expect(secondHeard).toHaveLength(1)

  second.release()
  expect(membership()).toBeUndefined()
})
