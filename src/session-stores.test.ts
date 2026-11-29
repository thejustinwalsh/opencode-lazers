import { createRequire } from "node:module"
import { expect, mock, test } from "bun:test"
import type { SessionRef } from "@opencode/plugin/gui"

// Bun resolves Solid's server build, where effects never run; the GUI runs the browser one.
const solid = (await import(
  createRequire(import.meta.url).resolve("solid-js/dist/solid.js")
)) as typeof import("solid-js")
void mock.module("solid-js", () => solid)
const { globalStores, withSessionStores } = await import("./session-stores.ts")

type Opened = { key: string; scope: unknown; session: SessionRef; disposed: boolean }
const declarations = {
  view: { scope: "session", schema: { schema: true }, initial: { open: [] } },
  prefs: { scope: "global", schema: {}, initial: {} },
} as never

function host() {
  const [listed, setListed] = solid.createSignal<readonly SessionRef[]>([])
  const [current, setCurrent] = solid.createSignal<SessionRef | undefined>()
  const opened: Opened[] = []
  let reads = 0
  const context = () => ({
    sessions: { list: () => (reads++, listed()), current: () => (reads++, current()) },
    storage: {
      store(key: string, options: { scope: { session: SessionRef } }) {
        const entry: Opened = {
          key,
          scope: options.scope,
          session: options.scope.session,
          disposed: false,
        }
        opened.push(entry)
        solid.onCleanup(() => (entry.disposed = true))
        return { entry, value: undefined, ready: () => false, update() {}, set() {} }
      },
    },
    stores: { prefs: "host global" },
    get signal() {
      return "host getter"
    },
  })
  return { listed, setListed, setCurrent, opened, context, reads: () => reads }
}
const session = (key: string, directory?: string) =>
  ({
    key,
    id: key,
    tab: key,
    location: directory ? { directory } : undefined,
  }) as never as SessionRef
type Built = { stores: { view(session: SessionRef): unknown; prefs: unknown }; signal: unknown }
const build = (context: object) =>
  withSessionStores(context as never, declarations) as never as Built

test("one handle per session, opened through public storage under the declared key", () =>
  solid.createRoot((dispose) => {
    const h = host()
    const ctx = build(h.context())
    const first = ctx.stores.view(session("a"))
    expect(ctx.stores.view(session("a"))).toBe(first)
    expect(ctx.stores.view(session("b"))).not.toBe(first)
    expect(h.opened.map((entry) => [entry.key, entry.session.key])).toEqual([
      ["view", "a"],
      ["view", "b"],
    ])
    // Everything else is still the host's context.
    expect(ctx.stores.prefs).toBe("host global")
    expect(ctx.signal).toBe("host getter")
    // The ref a store keeps follows the host's live one: it opens once the location is known.
    expect(h.opened[0]!.session.location).toBeUndefined()
    h.setListed([session("a", "/work")])
    expect(h.opened[0]!.session.location?.directory).toBe("/work" as never)
    dispose()
  }))

test("a mounted session opens its stores; a closed tab drops them and a return opens them again", () => {
  const h = host()
  solid.createRoot(() => {
    build(h.context())
  })
  h.setCurrent(session("a"))
  expect(h.opened.map((entry) => entry.session.key)).toEqual(["a"])
  h.setListed([session("a")])
  h.setCurrent(undefined)
  expect(h.opened[0]!.disposed).toBe(false)
  h.setListed([])
  expect(h.opened[0]!.disposed).toBe(true)
  h.setCurrent(session("a"))
  expect(h.opened.length).toBe(2)
  expect(h.opened[1]!.disposed).toBe(false)
})

test("a store opened inside a reader outlives that reader", () =>
  solid.createRoot((dispose) => {
    const h = host()
    const ctx = build(h.context())
    solid.createRoot((unmount) => {
      ctx.stores.view(session("a"))
      unmount()
    })
    expect(h.opened[0]!.disposed).toBe(false)
    dispose()
    expect(h.opened[0]!.disposed).toBe(true)
  }))

test("replaced plugin instances leave no observer and are collectible", async () => {
  const h = host()
  const instances: WeakRef<object>[] = []
  let stopHost!: () => void
  solid.createRoot((dispose) => {
    stopHost = dispose
    for (let index = 0; index < 20; index++)
      solid.createRoot((unload) => {
        const setup = { source: new Uint8Array(1024 * 1024) }
        instances.push(new WeakRef(setup))
        const ctx = build({ ...h.context(), setup })
        ctx.stores.view(session("a"))
        unload()
        // A late call after the plugin went away reads nothing and opens nothing.
        const late = ctx.stores.view(session("late")) as { ready(): boolean; value: unknown }
        expect([late.ready(), late.value]).toEqual([false, undefined])
      })
  })
  expect(h.opened.length).toBe(20)
  expect(h.opened.every((entry) => entry.disposed)).toBe(true)
  const before = h.reads()
  h.setListed([session("a")])
  h.setCurrent(session("a"))
  expect(h.reads()).toBe(before)
  h.opened.length = 0
  for (let round = 0; round < 10; round++) {
    await Bun.sleep(10)
    Bun.gc(true)
  }
  expect(instances.filter((ref) => ref.deref()).length).toBe(0)
  stopHost()
})

test("the plugin declares no session store to the host", () => {
  expect(Object.keys(globalStores(declarations))).toEqual(["prefs"])
})
