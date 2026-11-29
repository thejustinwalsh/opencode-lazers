import type {
  Context,
  Persisted,
  SessionRef,
  SetupContext,
  StoreDeclaration,
} from "@opencode/plugin/gui"
import { createRenderEffect, createRoot, getOwner, onCleanup, untrack } from "solid-js"

/**
 * Session view state, opened through the public `ctx.storage.store` under this plugin's own owner.
 *
 * A declared `Store.session` makes the host (through 2.4.2) start an observer outside the plugin's
 * root that it never disposes; the observer keeps every replaced plugin, its compiled source
 * included, alive in the window (`design/contributions/opencode-session-store-lifetime`). The host
 * opens a declared session store with this same call, so the stored keys and values are the same.
 */
type Declarations = Record<string, StoreDeclaration>
type SessionNames<D> = {
  [K in keyof D]: D[K] extends { readonly scope: "session" } ? K : never
}[keyof D]
type SessionHandles = Record<string, (session: SessionRef) => Persisted<object>>

/** The stores the host opens itself: what the plugin's definition declares. */
export function globalStores<D extends Declarations>(declarations: D) {
  return Object.fromEntries(
    Object.entries(declarations).filter(([, declaration]) => declaration.scope === "global"),
  ) as unknown as Omit<D, SessionNames<D>>
}

const closed: Persisted<object> = {
  value: undefined,
  ready: () => false,
  update: () => {},
  set: () => {},
}

/**
 * The setup context with `stores` completed by the session stores of `declarations`. Call it in
 * setup: the stores end with the plugin, and a session's stores end when its tab closes.
 */
export function withSessionStores<D extends Declarations>(
  ctx: Context & { readonly stores: object },
  declarations: D,
): SetupContext<{ stores: D }> {
  const owner = getOwner()
  type Open = { handles: Record<string, Persisted<object>>; seen: boolean; dispose(): void }
  const sessions = new Map<string, Open>()
  let disposed = false

  const open = (session: SessionRef): Open => {
    const existing = sessions.get(session.key)
    if (existing) return existing
    // The host's ref of an open tab is live; the one given stands in while no tab lists it.
    const current = () => ctx.sessions.list().find((item) => item.key === session.key) ?? session
    const ref: SessionRef = {
      key: session.key,
      id: session.id,
      get tab() {
        return current().tab
      },
      get server() {
        return current().server
      },
      get pending() {
        return current().pending
      },
      get location() {
        return current().location
      },
    }
    const opened = createRoot(
      (dispose): Open => ({
        handles: Object.fromEntries(
          Object.entries(declarations)
            .filter(([, declaration]) => declaration.scope === "session")
            .map(([name, { schema, initial, from }]) => [
              name,
              ctx.storage.store(name, {
                schema,
                initial,
                ...(from ? { from } : {}),
                scope: { session: ref },
              }) as Persisted<object>,
            ]),
        ),
        seen: false,
        dispose,
      }),
      owner,
    )
    sessions.set(session.key, opened)
    return opened
  }

  createRenderEffect(() => {
    const routed = ctx.sessions.current()
    const listed = new Set(ctx.sessions.list().map((session) => session.key))
    if (routed) listed.add(routed.key)
    untrack(() => {
      // A mounted session loads its stores before its panels read them.
      if (routed) open(routed)
      for (const [key, entry] of sessions)
        if (listed.has(key)) entry.seen = true
        else if (entry.seen) {
          // Its tab closed. One no tab has listed yet, such as a link's target, is kept.
          sessions.delete(key)
          entry.dispose()
        }
    })
  })
  onCleanup(() => {
    disposed = true
    for (const entry of sessions.values()) entry.dispose()
    sessions.clear()
  })

  const handles: SessionHandles = {}
  for (const [name, declaration] of Object.entries(declarations))
    if (declaration.scope === "session")
      handles[name] = (session) => (disposed ? closed : untrack(() => open(session)).handles[name]!)
  // The host's context is getters over its own closures: inherit them, replace only `stores`.
  return Object.create(ctx, {
    stores: { enumerable: true, value: { ...ctx.stores, ...handles } },
  }) as SetupContext<{ stores: D }>
}
