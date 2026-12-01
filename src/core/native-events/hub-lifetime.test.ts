import { afterEach, expect, spyOn, test } from "bun:test"
import { Cause, Effect, Fiber, Queue, Stream } from "effect"
import { joinNativeEvents, nativeEventSubscriptions } from "../event-hub.ts"

// Lifetime counterexamples for the single shared subscription: retry ownership,
// providers that end right after carrying something, callback re-entrancy and
// multi-type key equivalence.

let sequence = 0
const nextTypes = (name: string) => [`hub.lifetime.${name}.${++sequence}`]
const stats = (types: readonly string[]) =>
  nativeEventSubscriptions().find((hub) => hub.types === [...types].sort().join("|"))

/** A provider whose every subscription is counted while it is live. */
function provider(stream: () => Stream.Stream<unknown, unknown>) {
  const state = { subscribes: 0, live: 0 }
  const ctx = {
    event: {
      subscribe: () => {
        state.subscribes++
        state.live++
        return stream().pipe(Stream.ensuring(Effect.sync(() => state.live--)))
      },
    },
  } as never
  return { state, ctx }
}

const failing = () => provider(() => Stream.fail("closed"))

test("one retry owner: joins during the pause do not multiply paced attempts", async () => {
  const types = nextTypes("retry-owner")
  const copies = Array.from({ length: 5 }, failing)
  const leaves: (() => void)[] = []
  try {
    for (const [index, copy] of copies.entries()) {
      leaves.push(joinNativeEvents(copy.ctx, types, { event: () => {} }, `/loc-${index}`))
      await Bun.sleep(100)
    }
    await Bun.sleep(1_000)
    const total = () => copies.reduce((sum, copy) => sum + copy.state.subscribes, 0)
    const before = total()
    await Bun.sleep(2_000)
    // Every member's stream has died: one paced attempt per pause remains,
    // never one per join that happened during an earlier pause.
    expect(total() - before).toBeLessThanOrEqual(3)
  } finally {
    for (const leave of leaves) leave()
  }
})

test("final leave cancels the pending retry and releases the retired context", async () => {
  const types = nextTypes("retired-context")
  let subscribes = 0
  let gap!: () => void
  const failed = new Promise<void>((resolve) => {
    gap = resolve
  })
  const settled: Promise<void>[] = []
  const fork = Effect.runFork
  const forking = spyOn(Effect, "runFork").mockImplementation((effect, options) => {
    const fiber = fork(effect, options)
    settled.push(Effect.runPromise(Fiber.await(fiber)).then(() => {}))
    return fiber
  })
  const handle: { leave?: () => void } = {}
  const join = () => {
    const ctx = { event: { subscribe: () => (subscribes++, Stream.fail("closed")) } }
    handle.leave = joinNativeEvents(ctx as never, types, { event: () => {}, gap })
    return new WeakRef(ctx)
  }
  let ref: WeakRef<object>
  try {
    ref = join()
    await failed
    expect(subscribes).toBe(1)
    expect(settled).toHaveLength(2) // failed subscription and paced retry
  } finally {
    handle.leave?.()
    // The consumer drops its leave handle as a disposed plugin copy does.
    delete handle.leave
    forking.mockRestore()
    await Promise.all(settled)
  }
  expect(stats(types)).toBeUndefined()
  for (let round = 0; round < 5; round++) {
    // deref() keeps the referent alive until the end of its job, even across gc().
    await Bun.sleep(0)
    Bun.gc(true)
    await Bun.sleep(10)
    if (!ref.deref()) break
  }
  // Nothing pending still holds the host context after the hub retired.
  expect(ref.deref()).toBeUndefined()
  await Bun.sleep(1_200)
  expect(subscribes).toBe(1)
})

test("providers that end right after carrying a unique event do not ping-pong", async () => {
  for (const end of ["ended", "failed"] as const) {
    const types = nextTypes(`pingpong-${end}`)
    let unique = 0
    const flaky = () =>
      provider(() =>
        Stream.concat(
          Stream.make({ id: `evt_${end}_${++unique}` }),
          end === "failed" ? Stream.fail("closed") : Stream.empty,
        ),
      )
    const a = flaky()
    const b = flaky()
    const gaps: unknown[] = []
    const leaveA = joinNativeEvents(
      a.ctx,
      types,
      { event: () => {}, gap: (r) => gaps.push(r) },
      "/a",
    )
    const leaveB = joinNativeEvents(b.ctx, types, { event: () => {} }, "/b")
    try {
      await Bun.sleep(100)
      // Each context whose stream died waits out the pause; no full-speed loop.
      expect(a.state.subscribes + b.state.subscribes).toBeLessThanOrEqual(2)
      await Bun.sleep(1_100)
      expect(a.state.subscribes + b.state.subscribes).toBeLessThanOrEqual(4)
      expect(stats(types)!.subscriptions).toBeLessThanOrEqual(1)
    } finally {
      leaveA()
      leaveB()
    }
  }
})

test("a healthy provider takes over from periodically ending ones and keeps the stream", async () => {
  const types = nextTypes("healthy-service")
  let unique = 0
  const flaky = () =>
    provider(() => Stream.concat(Stream.make({ id: `evt_flaky_${++unique}` }), Stream.empty))
  const queue = Effect.runSync(Queue.unbounded<unknown>())
  const healthy = provider(() => Stream.fromQueue(queue))
  const a = flaky()
  const b = flaky()
  const heard: unknown[] = []
  const leaves = [
    joinNativeEvents(a.ctx, types, { event: (e) => heard.push(e) }, "/a"),
    joinNativeEvents(healthy.ctx, types, { event: () => {} }, "/healthy"),
    joinNativeEvents(b.ctx, types, { event: () => {} }, "/b"),
  ]
  try {
    await Bun.sleep(100)
    expect(stats(types)!.ownerLocation).toBe("/healthy")
    expect(healthy.state).toEqual({ subscribes: 1, live: 1 })
    await Effect.runPromise(Queue.offer(queue, { id: "evt_steady" }))
    await Bun.sleep(1_200)
    expect(healthy.state).toEqual({ subscribes: 1, live: 1 })
    expect(a.state.subscribes + b.state.subscribes).toBe(2)
    expect(heard.map((e) => (e as { id: string }).id)).toContain("evt_steady")
  } finally {
    for (const leave of leaves) leave()
  }
})

/**
 * A provider that dies (`failed` or `ended`) for its first `dies` subscriptions,
 * then serves a live queue: an older context that recovers after failing once.
 */
function recovering(dies: number, end: "failed" | "ended") {
  const queue = Effect.runSync(Queue.unbounded<unknown>())
  let calls = 0
  const copy = provider(() =>
    ++calls <= dies
      ? end === "failed"
        ? Stream.fail("closed")
        : Stream.empty
      : Stream.fromQueue(queue),
  )
  return { ...copy, queue }
}

for (const end of ["failed", "ended"] as const)
  for (const [count, dies, wait] of [
    [2, 2, 3_600],
    [3, 1, 1_600],
  ] as const)
    test(`paced retry reaches an older recovered provider among ${count} (${end})`, async () => {
      const types = nextTypes(`recover-${count}-${end}`)
      const older = recovering(dies, end)
      const dead = Array.from({ length: count - 1 }, () =>
        provider(() => (end === "failed" ? Stream.fail("closed") : Stream.empty)),
      )
      const heard: unknown[] = []
      const leaves = [
        joinNativeEvents(older.ctx, types, { event: (e) => heard.push(e) }, "/older"),
        ...dead.map((copy, index) =>
          joinNativeEvents(copy.ctx, types, { event: () => {} }, `/dead-${index}`),
        ),
      ]
      try {
        await Bun.sleep(100)
        // Every context died once (fast handover through never-died members only).
        expect([older, ...dead].map((copy) => copy.state.subscribes)).toEqual(
          Array.from({ length: count }, () => 1),
        )
        await Bun.sleep(wait)
        // The paced retry cycles past the newest member and reaches the older one.
        expect(stats(types)).toMatchObject({ subscriptions: 1, ownerLocation: "/older" })
        expect(older.state.live).toBe(1)
        const attempts = [older, ...dead].reduce((sum, copy) => sum + copy.state.subscribes, 0)
        // One fast attempt per member, then one per pause: never a hot loop.
        expect(attempts).toBeLessThanOrEqual(count + dies + count)
        await Effect.runPromise(Queue.offer(older.queue, { id: `evt_recovered_${end}` }))
        await Bun.sleep(30)
        expect(heard).toEqual([{ id: `evt_recovered_${end}` }])
        await Bun.sleep(1_100)
        // Recovered: no further attempts while the older provider stays live.
        expect([older, ...dead].reduce((sum, copy) => sum + copy.state.subscribes, 0)).toBe(
          attempts,
        )
      } finally {
        for (const leave of leaves) leave()
      }
    })

test("a gap callback that joins a member leaves exactly one live subscription", async () => {
  const types = nextTypes("gap-join")
  const queue = Effect.runSync(Queue.unbounded<unknown, Cause.Done>())
  const first = provider(() => Stream.fromQueue(queue))
  const standby = provider(() => Stream.never)
  const joined = provider(() => Stream.never)
  let leaveJoined: (() => void) | undefined
  const leaveFirst = joinNativeEvents(
    first.ctx,
    types,
    {
      event: () => {},
      gap: () => {
        leaveJoined ??= joinNativeEvents(joined.ctx, types, { event: () => {} }, "/joined")
      },
    },
    "/first",
  )
  const leaveStandby = joinNativeEvents(standby.ctx, types, { event: () => {} }, "/standby")
  try {
    await Bun.sleep(30)
    await Effect.runPromise(Queue.offer(queue, { id: "evt_1" }))
    await Bun.sleep(30)
    await Effect.runPromise(Queue.end(queue))
    await Bun.sleep(50)
    expect(first.state.live + standby.state.live + joined.state.live).toBe(1)
    expect(stats(types)!.subscriptions).toBe(1)
  } finally {
    leaveFirst()
    leaveStandby()
    leaveJoined?.()
  }
})

test("an attached callback that removes the owner or a listener is honoured", async () => {
  const types = nextTypes("attached-reentry")
  const a = provider(() => Stream.never)
  const b = provider(() => Stream.never)
  const attached = { a: 0, b: 0, c: 0 }
  let leaveA: () => void = () => {}
  let leaveC: () => void = () => {}
  leaveA = joinNativeEvents(
    a.ctx,
    types,
    {
      event: () => {},
      attached: () => {
        attached.a++
        // The owner's own consumer retires during the announcement.
        if (attached.a === 1) {
          leaveC()
          leaveA()
        }
      },
    },
    "/a",
  )
  leaveC = joinNativeEvents(
    provider(() => Stream.never).ctx,
    types,
    { event: () => {}, attached: () => attached.c++ },
    "/c",
  )
  const leaveB = joinNativeEvents(
    b.ctx,
    types,
    { event: () => {}, attached: () => attached.b++ },
    "/b",
  )
  try {
    await Bun.sleep(50)
    // The retired owner never subscribes; a member that left is not announced to.
    expect(a.state.subscribes).toBe(0)
    expect(attached.c).toBe(0)
    expect(b.state).toEqual({ subscribes: 1, live: 1 })
    expect(stats(types)).toMatchObject({ listeners: 1, subscriptions: 1, ownerLocation: "/b" })
  } finally {
    leaveB()
  }
})

test("multi-type sets in any order share one hub and one subscription", async () => {
  const types = [`hub.lifetime.multi.b.${++sequence}`, `hub.lifetime.multi.a.${sequence}`]
  const queue = Effect.runSync(Queue.unbounded<unknown>())
  const requested: string[][] = []
  const ctx = (tag: string) =>
    ({
      event: {
        subscribe: (input: { types: readonly string[] }) => {
          requested.push([tag, ...input.types])
          return Stream.fromQueue(queue)
        },
      },
    }) as never
  const heardA: unknown[] = []
  const heardB: unknown[] = []
  const leaveA = joinNativeEvents(ctx("a"), types, { event: (e) => heardA.push(e) }, "/a")
  const leaveB = joinNativeEvents(
    ctx("b"),
    [...types].reverse(),
    { event: (e) => heardB.push(e) },
    "/b",
  )
  try {
    await Bun.sleep(30)
    expect(nativeEventSubscriptions().filter((hub) => hub.types.includes(".multi."))).toHaveLength(
      1,
    )
    expect(stats(types)).toMatchObject({ listeners: 2, subscriptions: 1 })
    expect(requested).toEqual([["a", ...types]])
    for (const event of [
      { id: "e1", type: types[0] },
      { id: "e2", type: types[1] },
    ])
      await Effect.runPromise(Queue.offer(queue, event))
    await Bun.sleep(30)
    expect(heardA).toEqual(heardB)
    expect(heardA.map((e) => (e as { id: string }).id)).toEqual(["e1", "e2"])
  } finally {
    leaveA()
    leaveB()
  }
  expect(stats(types)).toBeUndefined()
})

afterEach(() => {
  expect(nativeEventSubscriptions().filter((hub) => hub.types.startsWith("hub.lifetime."))).toEqual(
    [],
  )
})
