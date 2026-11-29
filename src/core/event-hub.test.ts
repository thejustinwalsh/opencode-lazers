import { afterEach, expect, test } from "bun:test"
import { Cause, Effect, Queue, Stream } from "effect"
import { joinNativeEvents, nativeEventSubscriptions } from "./event-hub.ts"

const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))

let sequence = 0
/**
 * `count` fake plugin copies, each with its own host subscription once the hub
 * attaches it. A stream exists only while its copy owns the single subscription:
 * a copy that never owned it hears nothing from the host directly, only through
 * the fan-out, as in the real server-wide stream.
 */
function world(count: number, opts: { sameLocation?: boolean } = {}) {
  const types = [`hub.test.${++sequence}`]
  const key = types[0]!
  const copies = Array.from({ length: count }, (_, index) => {
    const state = {
      directory: opts.sameLocation ? "/same" : `/loc-${index}`,
      subscribes: 0,
      queue: undefined as Queue.Queue<unknown, Cause.Done> | undefined,
    }
    return {
      state,
      ctx: {
        event: {
          subscribe: () => {
            state.subscribes++
            state.queue = Effect.runSync(Queue.unbounded<unknown, Cause.Done>())
            return Stream.fromQueue(state.queue)
          },
        },
      },
    }
  })
  const emit = async (event: { id?: string; type?: string; location: string }) => {
    let carried = false
    for (const copy of copies)
      if (copy.state.queue) {
        carried = true
        await Effect.runPromise(Queue.offer(copy.state.queue, event))
      }
    if (!carried) throw new Error("The native event stream is not attached")
  }
  const heard = copies.map(() => [] as unknown[])
  const gaps = copies.map(() => 0)
  const attached = copies.map(() => 0)
  const leave = copies.map((copy, index) =>
    joinNativeEvents(
      copy.ctx as never,
      types,
      {
        attached: () => attached[index]!++,
        event: (event) => heard[index]!.push(event),
        gap: () => gaps[index]!++,
      },
      copy.state.directory,
    ),
  )
  const stats = () => nativeEventSubscriptions().find((hub) => hub.types === key)!
  const subscribes = () => copies.map((copy) => copy.state.subscribes)
  const leaveAll = () => leave.forEach((fn) => fn())
  return {
    copies,
    emit,
    heard,
    gaps,
    attached,
    leave,
    stats,
    subscribes,
    leaveAll,
    key,
  }
}

const ids = (events: unknown[]) => events.map((event) => (event as { id: string }).id)

test("one shared subscription serves every location and each listener hears each event once", async () => {
  const w = world(3)
  await tick()
  expect(w.subscribes()).toEqual([1, 0, 0])
  expect(w.stats()).toMatchObject({ listeners: 3, subscriptions: 1 })
  await w.emit({ id: "evt_1", location: "/loc-0" })
  await w.emit({ id: "evt_2", location: "/loc-1" })
  await tick()
  for (const heard of w.heard) expect(ids(heard)).toEqual(["evt_1", "evt_2"])
  // One stream carries each event once: first-seen only, no duplicates.
  expect(w.stats()).toMatchObject({ opened: 1, firstSeen: 2, duplicates: 0, gaps: 0 })
  expect(w.gaps).toEqual([0, 0, 0])
  w.leaveAll()
  expect(nativeEventSubscriptions().find((hub) => hub.types === w.key)).toBeUndefined()
})

test("equivalent type-set ordering shares one hub", async () => {
  const types = [`hub.order.${++sequence}`]
  const heardA: unknown[] = []
  const heardB: unknown[] = []
  const queue = Effect.runSync(Queue.unbounded<unknown>())
  const ctx = { event: { subscribe: () => Stream.fromQueue(queue) } } as never
  const leaveA = joinNativeEvents(ctx, [...types].sort(), { event: (e) => heardA.push(e) }, "/a")
  const leaveB = joinNativeEvents(ctx, [...types].reverse(), { event: (e) => heardB.push(e) }, "/b")
  await tick()
  expect(
    nativeEventSubscriptions().filter((hub) => hub.types === [...types].sort().join("|")),
  ).toHaveLength(1)
  expect(
    nativeEventSubscriptions().find((h) => h.types === [...types].sort().join("|")),
  ).toMatchObject({
    listeners: 2,
    subscriptions: 1,
  })
  await Effect.runPromise(Queue.offer(queue, { id: "evt_1" }))
  await tick()
  expect(heardA).toHaveLength(1)
  expect(heardB).toHaveLength(1)
  leaveA()
  leaveB()
})

test("ten copies share one subscription; each of ten listeners hears each event once", async () => {
  const w = world(10)
  await tick()
  expect(w.subscribes().reduce((sum, count) => sum + count, 0)).toBe(1)
  expect(w.stats()).toMatchObject({ listeners: 10, subscriptions: 1 })
  for (let index = 0; index < 20; index++)
    await w.emit({ id: `evt_${index}`, location: `/loc-${index % 10}` })
  await tick()
  const expected = Array.from({ length: 20 }, (_, index) => `evt_${index}`)
  for (const heard of w.heard) expect(ids(heard)).toEqual(expected)
  expect(w.stats()).toMatchObject({ firstSeen: 20, duplicates: 0 })
  w.leaveAll()
})

test("same-location old/new overlap: the replacement takes over and nothing after it is lost", async () => {
  const w = world(2, { sameLocation: true })
  await tick()
  expect(w.subscribes()).toEqual([1, 0])
  // The old generation leaves: the newest standby subscribes in the same call.
  w.leave[0]!()
  await tick()
  expect(w.stats()).toMatchObject({ listeners: 1, subscriptions: 1, handovers: 1 })
  expect(w.subscribes()).toEqual([1, 1])
  // A leave hands over without a gap; the new attach resynchronizes consumers.
  expect(w.gaps).toEqual([0, 0])
  await w.emit({ id: "evt_after", location: "/same" })
  await tick()
  expect(ids(w.heard[1]!)).toEqual(["evt_after"])
  expect(w.heard[0]).toHaveLength(0)
  w.leaveAll()
})

test("selected-provider departure retains listeners and delivers post-handover events", async () => {
  const w = world(3)
  await tick()
  // The owner leaves: newest standby takes over at once.
  w.leave[0]!()
  await tick()
  expect(w.stats()).toMatchObject({ subscriptions: 1, handovers: 1 })
  expect(w.subscribes()[2]).toBe(1)
  await w.emit({ id: "evt_during", location: "/loc-1" })
  await tick()
  // The new owner leaves too: a second handover, still nothing lost.
  w.leave[2]!()
  await tick()
  await w.emit({ id: "evt_last", location: "/loc-2" })
  await tick()
  expect(w.stats()).toMatchObject({ subscriptions: 1, listeners: 1, handovers: 2 })
  expect(ids(w.heard[1]!)).toEqual(["evt_during", "evt_last"])
  expect(w.gaps).toEqual([0, 0, 0])
  w.leaveAll()
})

test("a standby copy leaving changes nothing; one remaining copy holds the only subscription", async () => {
  const w = world(3)
  await tick()
  w.leave[2]!()
  expect(w.stats()).toMatchObject({ subscriptions: 1, handovers: 0 })
  w.leave[0]!()
  await tick()
  expect(w.stats()).toMatchObject({ subscriptions: 1, listeners: 1 })
  await w.emit({ id: "evt_solo", location: "/loc-1" })
  await tick()
  expect(ids(w.heard[1]!)).toEqual(["evt_solo"])
  w.leaveAll()
})

test("an ended stream that was carrying events hands a different survivor over at once", async () => {
  const w = world(3)
  await tick()
  await w.emit({ id: "evt_before", location: "/loc-0" })
  await tick()
  const attachedBefore = [...w.attached]
  await Effect.runPromise(Queue.end(w.copies[0]!.state.queue!))
  await tick()
  // Every listener is told the stream ended; a different survivor subscribes.
  expect(w.gaps.every((count) => count >= 1)).toBe(true)
  expect(w.stats()).toMatchObject({ subscriptions: 1, gaps: 1, handovers: 1 })
  expect(w.stats().ownerLocation).not.toBe("/loc-0")
  expect(w.subscribes()[0]).toBe(1)
  expect(
    w
      .subscribes()
      .slice(1)
      .reduce((sum, count) => sum + count, 0),
  ).toBe(1)
  expect(w.attached.some((count, index) => count > attachedBefore[index]!)).toBe(true)
  await w.emit({ id: "evt_next", location: "/loc-2" })
  await tick()
  for (const heard of w.heard.slice(1)) {
    expect(ids(heard)).toContain("evt_before")
    expect(ids(heard)).toContain("evt_next")
  }
  w.leaveAll()
})

test("a lone ended stream does not hot-loop: bounded attempts, retry after the pause", async () => {
  const queue = Effect.runSync(Queue.unbounded<unknown, Cause.Done>())
  let subscribes = 0
  const gaps: (string | undefined)[] = []
  const heard: unknown[] = []
  const leave = joinNativeEvents(
    {
      event: {
        subscribe: () => {
          subscribes++
          return Stream.fromQueue(queue)
        },
      },
    } as never,
    [`hub.lone-ended.${++sequence}`],
    {
      event: (event) => heard.push(event),
      gap: (reason) => gaps.push(reason),
    },
    "/solo",
  )
  await tick()
  expect(subscribes).toBe(1)
  await Effect.runPromise(Queue.end(queue))
  await Bun.sleep(50)
  // The only context's stream died: no immediate reattach.
  expect(subscribes).toBe(1)
  expect(gaps).toEqual(["ended"])
  await Bun.sleep(1_300)
  // The pause expires: exactly one delayed retry, which ends at once and waits again.
  expect(subscribes).toBe(2)
  expect(gaps).toEqual(["ended", "ended"])
  leave()
  await Bun.sleep(50)
  expect(subscribes).toBe(2)
})

test("a lone failed stream does not hot-loop: bounded attempts, retry after the pause", async () => {
  let subscribes = 0
  const gaps: (string | undefined)[] = []
  const leave = joinNativeEvents(
    { event: { subscribe: () => (subscribes++, Stream.fail("closed")) } } as never,
    [`hub.lone-failed.${++sequence}`],
    { event: () => {}, gap: (reason) => gaps.push(reason) },
    "/solo",
  )
  await Bun.sleep(50)
  expect(subscribes).toBe(1)
  expect(gaps).toEqual(["failed"])
  await Bun.sleep(1_300)
  expect(subscribes).toBe(2)
  expect(gaps).toEqual(["failed", "failed"])
  await Bun.sleep(1_200)
  // One attempt per pause, never a hot loop.
  expect(subscribes).toBe(3)
  leave()
  await Bun.sleep(50)
  expect(subscribes).toBe(3)
})

test("two always-failing providers do not hot-loop against each other", async () => {
  let subscribes = 0
  const gaps: (string | undefined)[] = []
  const types = [`hub.duo-failed.${++sequence}`]
  const failing = { event: { subscribe: () => (subscribes++, Stream.fail("closed")) } } as never
  const leaveA = joinNativeEvents(
    failing,
    types,
    { event: () => {}, gap: (r) => gaps.push(r) },
    "/a",
  )
  const leaveB = joinNativeEvents(
    failing,
    types,
    { event: () => {}, gap: (r) => gaps.push(r) },
    "/b",
  )
  try {
    await Bun.sleep(50)
    // Neither the lone retry nor the handover may reattach at once.
    expect(subscribes).toBeLessThanOrEqual(2)
    const early = subscribes
    await Bun.sleep(2_500)
    // About one attempt per pause, shared by both members — not thousands.
    expect(subscribes - early).toBeLessThanOrEqual(4)
    expect(nativeEventSubscriptions().find((hub) => hub.types === types.join("|"))).toMatchObject({
      listeners: 2,
    })
    expect(
      nativeEventSubscriptions().find((hub) => hub.types === types.join("|"))!.subscriptions,
    ).toBeLessThanOrEqual(1)
  } finally {
    leaveA()
    leaveB()
  }
  await Bun.sleep(50)
  const parked = subscribes
  await Bun.sleep(1_300)
  // Cancellation parks every retry: leaving stops all attempts.
  expect(subscribes).toBe(parked)
})

test("a failed stream with no survivor reattaches the same member and names the cause", async () => {
  const queue = Effect.runSync(Queue.unbounded<unknown>())
  let subscribes = 0
  const gaps: (string | undefined)[] = []
  const heard: unknown[] = []
  const leave = joinNativeEvents(
    {
      event: {
        subscribe: () => {
          subscribes++
          return Stream.fromQueue(queue).pipe(
            Stream.mapEffect((event) =>
              event === "boom" ? Effect.fail(new Error("lost")) : Effect.succeed(event),
            ),
          )
        },
      },
    } as never,
    [`hub.reattach.${++sequence}`],
    {
      event: (event) => heard.push(event),
      gap: (reason) => gaps.push(reason),
    },
    "/solo",
  )
  await tick()
  expect(subscribes).toBe(1)
  await Effect.runPromise(Queue.offer(queue, "boom"))
  await tick(1_300)
  expect(gaps).toEqual(["failed"])
  expect(subscribes).toBe(2)
  leave()
})

test("a synchronous subscribe failure hands over to a surviving provider", async () => {
  const types = [`hub.sync-fail.${++sequence}`]
  let attempts = 0
  const working = Effect.runSync(Queue.unbounded<unknown>())
  const dead = {
    event: {
      subscribe: (): Stream.Stream<unknown, unknown> => {
        attempts++
        throw new Error("No live LAZERS location can provide native capabilities")
      },
    },
  } as never
  const live = { event: { subscribe: () => Stream.fromQueue(working) } } as never
  const heardDead: unknown[] = []
  const heardLive: unknown[] = []
  const gaps: (string | undefined)[] = []
  const leaveDead = joinNativeEvents(
    dead,
    types,
    { event: (e) => heardDead.push(e), gap: (r) => gaps.push(r) },
    "/old",
  )
  const leaveLive = joinNativeEvents(
    live,
    types,
    { event: (e) => heardLive.push(e), gap: (r) => gaps.push(r) },
    "/new",
  )
  await tick(100)
  // The dead owner fails at once; the surviving provider never died, so it
  // takes over immediately.
  expect(attempts).toBe(1)
  expect(nativeEventSubscriptions().find((hub) => hub.types === types.join("|"))).toMatchObject({
    subscriptions: 1,
    ownerLocation: "/new",
  })
  for (let waited = 0; waited < 100 && heardLive.length === 0; waited++) {
    await Effect.runPromise(Queue.offer(working, { id: "evt_live", location: "/new" }))
    await tick(50)
  }
  const stats = nativeEventSubscriptions().find((hub) => hub.types === types.join("|"))!
  expect(stats).toMatchObject({ listeners: 2, subscriptions: 1 })
  expect(stats.ownerLocation).toBe("/new")
  expect(ids(heardDead)).toEqual(["evt_live"])
  expect(ids(heardLive)).toEqual(["evt_live"])
  leaveDead()
  leaveLive()
})

test("duplicate ids are delivered once; events without ids are never merged", async () => {
  const w = world(2)
  await tick()
  await w.emit({ id: "evt_same", location: "/loc-0" })
  await w.emit({ id: "evt_same", location: "/loc-0" })
  await w.emit({ location: "/loc-1" })
  await w.emit({ location: "/loc-1" })
  await tick()
  for (const heard of w.heard) {
    expect(ids(heard.filter((e) => (e as { id?: string }).id))).toEqual(["evt_same"])
    expect(heard.length).toBe(3)
  }
  expect(w.stats()).toMatchObject({ firstSeen: 1, duplicates: 1, unidentified: 2 })
  w.leaveAll()
})

test("the recent-id set is bounded by its byte budget and evicts oldest first", async () => {
  const heard: unknown[] = []
  const queue = Effect.runSync(Queue.unbounded<unknown>())
  const leave = joinNativeEvents(
    { event: { subscribe: () => Stream.fromQueue(queue) } } as never,
    [`hub.budget.${++sequence}`],
    { event: (event) => heard.push(event) },
    "/solo",
    { maxBytes: 418 * 3 },
  )
  await tick()
  for (let index = 0; index < 10; index++)
    await Effect.runPromise(Queue.offer(queue, { id: `evt_${index}`, location: "/solo" }))
  await tick()
  expect(heard.length).toBe(10)
  const stats = nativeEventSubscriptions().find((hub) => hub.types.startsWith("hub.budget."))!
  expect(stats.retainedIDs).toBeLessThanOrEqual(3)
  expect(stats.retainedBytes).toBeLessThanOrEqual(418 * 3)
  // An evicted id that comes back is processed again, never refused.
  await Effect.runPromise(Queue.offer(queue, { id: "evt_0", location: "/solo" }))
  await tick()
  expect(heard.length).toBe(11)
  leave()
})

test("final leave retires the hub: no leaked subscription or context", async () => {
  const w = world(2)
  await tick()
  expect(w.stats().subscriptions).toBe(1)
  w.leaveAll()
  expect(nativeEventSubscriptions().find((hub) => hub.types === w.key)).toBeUndefined()
  // A later generation starts clean with its own single subscription.
  const next = world(1)
  await tick()
  expect(next.subscribes()).toEqual([1])
  next.leaveAll()
})

test("a deployed legacy hub cannot strand the replacement path", async () => {
  // An older generation's hub registry under its own key: the new path never
  // reads it, so whatever it owns retires with its own copies.
  const legacyKey = Symbol.for("lazers.native-event-hubs.v3")
  const host = globalThis as typeof globalThis & Record<symbol, unknown>
  const saved = host[legacyKey]
  host[legacyKey] = new Map([["legacy.types", { members: new Map(), subscribed: new Set([1, 2]) }]])
  try {
    const w = world(2)
    await tick()
    expect(w.subscribes().reduce((sum, count) => sum + count, 0)).toBe(1)
    expect(w.stats()).toMatchObject({ listeners: 2, subscriptions: 1 })
    await w.emit({ id: "evt_new", location: "/loc-1" })
    await tick()
    for (const heard of w.heard) expect(ids(heard)).toEqual(["evt_new"])
    w.leaveAll()
  } finally {
    if (saved === undefined) delete host[legacyKey]
    else host[legacyKey] = saved
  }
})

afterEach(() => {
  const leftovers = nativeEventSubscriptions().filter((hub) => hub.types.startsWith("hub."))
  expect(leftovers).toEqual([])
})
