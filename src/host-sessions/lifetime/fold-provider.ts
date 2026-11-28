import { NoCapabilityProviderError } from "../../core/capabilities.ts"
import { joinNativeEvents } from "../../core/event-hub.ts"
import type { NativeEventListener } from "../../core/event-hub.ts"

type EventContext = Parameters<typeof joinNativeEvents>[0]

type Provider = {
  id: symbol
  source?: object
  events?: EventContext
  location?: string
  types?: readonly string[]
  listener?: NativeEventListener
}

type ProviderPool<S extends object = object> = {
  key: string
  providers: Provider[]
  source?: S
  eventProvider?: symbol
  eventListener?: NativeEventListener
  leaveEvents?: () => void
}

const registryKey = Symbol.for("lazers.host-backed-fold-providers.v1")
type Registry = Map<string, ProviderPool>

const registry = () => {
  const host = globalThis as typeof globalThis & { [registryKey]?: Registry }
  return (host[registryKey] ??= new Map())
}

function eventProvider(pool: ProviderPool) {
  for (let index = pool.providers.length - 1; index >= 0; index--) {
    const provider = pool.providers[index]!
    if (provider.events && provider.types && provider.listener) return provider
  }
  return undefined
}

function leaveEventMembership(pool: ProviderPool) {
  const leave = pool.leaveEvents
  pool.leaveEvents = undefined
  pool.eventProvider = undefined
  pool.eventListener = undefined
  leave?.()
}

function joinEventMembership(pool: ProviderPool, next: Provider | undefined) {
  if (!next?.events || !next.types || !next.listener) return
  pool.eventProvider = next.id
  pool.eventListener = next.listener
  pool.leaveEvents = joinNativeEvents(next.events, next.types, next.listener, next.location)
}

function reconcileEvents(pool: ProviderPool) {
  const next = eventProvider(pool)
  if (pool.eventProvider === next?.id && pool.eventListener === next?.listener) return
  leaveEventMembership(pool)
  joinEventMembership(pool, next)
}

function sourceProxy<S extends object>(pool: ProviderPool<S>): S {
  const current = () => {
    for (let index = pool.providers.length - 1; index >= 0; index--) {
      const source = pool.providers[index]!.source
      if (source) return source
    }
    throw new NoCapabilityProviderError(pool.key)
  }
  return new Proxy({} as S, {
    get: (_target, property) => {
      const provider = current()
      const value = Reflect.get(provider, property, provider)
      return typeof value === "function" ? value.bind(provider) : value
    },
    has: (_target, property) => Reflect.has(current(), property),
  })
}

function poolFor<S extends object>(key: string): ProviderPool<S> {
  const pools = registry()
  let pool = pools.get(key) as ProviderPool<S> | undefined
  if (!pool) {
    pool = { key, providers: [] }
    pool.source = sourceProxy(pool)
    pools.set(key, pool)
  }
  return pool
}

/**
 * The current native source/client and event stream for one shared project fold.
 *
 * A fold is leased by database and canonical project, while cores are also keyed by code
 * generation. Each core therefore joins this pool; its latest live provider serves reads and one
 * event membership follows it. Releasing a provider drops every reference to its context.
 */
export function acquireFoldProvider<S extends object>(
  key: string,
  input: { source: S; events?: EventContext; location?: string },
) {
  const pool = poolFor<S>(key)
  const provider: Provider = {
    id: Symbol(key),
    source: input.source,
    ...(input.events ? { events: input.events } : {}),
    ...(input.location ? { location: input.location } : {}),
  }
  pool.providers.push(provider)
  reconcileEvents(pool)
  let released = false

  return {
    source: pool.source!,
    bindEvents(types: readonly string[], listener: NativeEventListener) {
      if (released) return
      provider.types = types
      provider.listener = listener
      reconcileEvents(pool)
    },
    release() {
      if (released) return
      released = true
      pool.providers = pool.providers.filter((candidate) => candidate !== provider)
      provider.source = undefined
      provider.events = undefined
      provider.location = undefined
      provider.types = undefined
      provider.listener = undefined
      reconcileEvents(pool)
      if (pool.providers.length === 0) {
        if (registry().get(key) === pool) registry().delete(key)
      }
    },
  }
}

/**
 * Upgrade a fold created by an earlier code generation to the current provider router.
 *
 * `leaseFold` intentionally preserves the first fold object across generations. Older fold
 * instances do not have `bindSource`, but their TypeScript-private source/client fields are normal
 * writable properties, so rebinding them keeps the existing writer and cursors in place.
 */
export function bindFoldSource<S extends object>(fold: object, source: S) {
  const bind = (fold as { bindSource?: (value: S) => void }).bindSource
  if (bind) {
    bind.call(fold, source)
    return
  }
  const property = "source" in fold ? "source" : "client"
  if (!Reflect.set(fold, property, source))
    throw new Error("The shared host-backed fold cannot accept a live provider")
}
