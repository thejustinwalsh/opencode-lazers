import type { ServerRef } from "@opencode/plugin/gui"
import type { OpenCodeClient } from "@opencode/client/promise"
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { unwrap } from "solid-js/store"
import { createDashboardContext } from "./context.ts"
import type { OperatorScope, OperatorTarget } from "../projects/operator-contract.ts"

export type DashboardEndpoint = {
  directory: string
  server: string
  client: OpenCodeClient
  signal: AbortSignal
  dashboard: ReturnType<typeof createDashboardContext>
  registry: OperatorScope
}

const all = { kind: "all" } as const

export function observeDashboard(
  server: () => ServerRef | undefined,
  target: () => OperatorTarget,
) {
  const client = createMemo(() => {
    const ref = server()
    return ref?.connected && ref.compatible !== false ? unwrap(ref.client) : undefined
  })
  const [revision, setRevision] = createSignal(0)
  const [endpoint, setEndpoint] = createSignal<DashboardEndpoint>()
  const [scope, setScope] = createSignal<OperatorScope>()
  const [discoveryError, setDiscoveryError] = createSignal<unknown>()
  const [scopeError, setScopeError] = createSignal<unknown>()
  let previous: { client: OpenCodeClient; server: string; closed: Set<string> } | undefined
  createEffect(() => {
    const connection = client()
    const ref = server()
    revision()
    setEndpoint(undefined)
    setDiscoveryError(undefined)
    if (!connection || !ref) {
      previous = undefined
      return
    }
    if (previous?.client !== connection || previous.server !== ref.id)
      previous = { client: connection, server: ref.id, closed: new Set() }
    const { closed } = previous
    const lifetime = new AbortController()
    let activeDirectory: string | undefined
    let inventory: Promise<Set<string>> | undefined
    // A missed shutdown is reconciled at the next RPC, including lease renewals and cleanup.
    // Share only concurrent reads; caching a positive result would allow a later call to boot it.
    const loadedLocations = () =>
      (inventory ??= connection.debug.location
        .list({ signal: AbortSignal.timeout(5_000) })
        .then((locations) => new Set(locations.map(({ directory }) => directory)))
        .finally(() => {
          inventory = undefined
        }))
    const retire = (directory: string) => {
      closed.add(directory)
      if (directory !== activeDirectory || lifetime.signal.aborted) return
      lifetime.abort()
      setRevision((value) => value + 1)
    }
    const locationLoaded = async (directory: string) => {
      if (closed.has(directory)) return false
      if (!(await loadedLocations()).has(directory)) {
        if (directory === activeDirectory) retire(directory)
        return false
      }
      return !closed.has(directory)
    }
    const off = ref.data.on("location.shutdown", ({ location }) => {
      if (
        lifetime.signal.aborted ||
        !location ||
        location.workspaceID !== undefined ||
        location.directory !== activeDirectory
      )
        return
      retire(location.directory)
    })
    onCleanup(() => {
      off()
      lifetime.abort()
    })
    void (async () => {
      const locations = await loadedLocations()
      let last: unknown
      for (const directory of locations) {
        lifetime.signal.throwIfAborted()
        if (closed.has(directory)) continue
        activeDirectory = directory
        const dashboard = createDashboardContext({
          client: () => connection,
          signal: lifetime.signal,
          observationDirectory: () => directory,
          canClose: () => !closed.has(directory),
          locationLoaded,
        })
        try {
          const registry = await dashboard.scope(all)
          lifetime.signal.throwIfAborted()
          setEndpoint({
            directory,
            server: ref.id,
            client: connection,
            signal: lifetime.signal,
            dashboard,
            registry,
          })
          return
        } catch (cause) {
          last = cause
        }
      }
      throw new Error("No loaded LAZERS endpoint is available on this server.", { cause: last })
    })().catch((cause) => {
      if (!lifetime.signal.aborted) setDiscoveryError(cause)
    })
  })
  createEffect(() => {
    const selected = endpoint()
    const choice = target()
    setScope(undefined)
    setScopeError(undefined)
    if (!selected) return
    if (choice.kind === "all") {
      setScope(selected.registry)
      return
    }
    let current = true
    onCleanup(() => {
      current = false
    })
    void selected.dashboard.scope(choice).then(
      (value) => {
        if (current) setScope(value)
      },
      (cause) => {
        if (current) setScopeError(cause)
      },
    )
  })
  return {
    endpoint,
    scope,
    client,
    error: () => discoveryError() ?? scopeError(),
    refresh: () => {
      previous = undefined
      setRevision((value) => value + 1)
    },
  }
}
