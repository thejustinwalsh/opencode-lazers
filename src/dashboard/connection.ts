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
    if (!connection || !ref) return
    if (previous?.client !== connection || previous.server !== ref.id)
      previous = { client: connection, server: ref.id, closed: new Set() }
    const { closed } = previous
    const lifetime = new AbortController()
    let activeDirectory: string | undefined
    const off = ref.data.on("location.shutdown", ({ location }) => {
      if (
        lifetime.signal.aborted ||
        !location ||
        location.workspaceID !== undefined ||
        location.directory !== activeDirectory
      )
        return
      closed.add(location.directory)
      lifetime.abort()
      setRevision((value) => value + 1)
    })
    onCleanup(() => {
      off()
      lifetime.abort()
    })
    void (async () => {
      const locations = await connection.debug.location.list({ signal: lifetime.signal })
      let last: unknown
      for (const directory of new Set(locations.map((location) => location.directory))) {
        lifetime.signal.throwIfAborted()
        if (closed.has(directory)) continue
        activeDirectory = directory
        const dashboard = createDashboardContext({
          client: () => connection,
          signal: lifetime.signal,
          observationDirectory: () => directory,
          canClose: () => !closed.has(directory),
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
