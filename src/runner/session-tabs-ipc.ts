import { Ipc } from "@opencode/plugin/gui/main"
import type { MainContext } from "@opencode/plugin/gui/main"
import { Schema } from "effect"

export const SessionTabs = Ipc.define({
  id: "lazers.session-tabs",
  methods: {
    observe: { input: Schema.Array(Schema.String), output: Schema.Void },
    claim: { input: Schema.String, output: Schema.Boolean },
  },
  events: { windowClosed: Schema.Void },
})

export function setupSessionTabsMain(ctx: MainContext) {
  const windowIDs = new WeakMap<object, number>()
  const track = (window: NonNullable<ReturnType<typeof ctx.windows.get>>) => {
    windowIDs.set(window, window.id)
  }
  for (const window of ctx.windows.list()) track(window)
  const opened = ctx.windows.on("open", track)
  const visible = new Map<number, Set<string>>()
  const opening = new Map<string, number>()
  const ipc = ctx.provide(SessionTabs, {
    observe(keys, caller) {
      visible.set(caller.window, new Set(keys))
      for (const key of keys) opening.delete(key)
    },
    claim(key, caller) {
      const owner = opening.get(key)
      if (
        (owner !== undefined && owner !== caller.window) ||
        [...visible.values()].some((tabs) => tabs.has(key))
      )
        return false
      opening.set(key, caller.window)
      return true
    },
  })
  const close = ctx.windows.on("close", (window) => {
    const id = windowIDs.get(window)
    if (id === undefined) return
    windowIDs.delete(window)
    visible.delete(id)
    for (const [key, owner] of opening) if (owner === id) opening.delete(key)
    ipc.emit("windowClosed", undefined)
  })
  ctx.signal.addEventListener(
    "abort",
    () => {
      opened()
      close()
      ipc.dispose()
    },
    { once: true },
  )
}
