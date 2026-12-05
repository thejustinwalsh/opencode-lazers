import { Ipc } from "@opencode/plugin/gui"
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
    visible.delete(window.id)
    for (const [key, owner] of opening) if (owner === window.id) opening.delete(key)
    ipc.emit("windowClosed", undefined)
  })
  ctx.signal.addEventListener(
    "abort",
    () => {
      close()
      ipc.dispose()
    },
    { once: true },
  )
}
