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
  const [error, setError] = createSignal<unknown>()
  createEffect(() => {
    const connection = client()
    const serverID = server()?.id
    revision()
    setEndpoint(undefined)
    setError(undefined)
    if (!connection || !serverID) return
    const lifetime = new AbortController()
    onCleanup(() => lifetime.abort())
    void (async () => {
      const locations = await connection.debug.location.list({ signal: lifetime.signal })
      let last: unknown
      for (const directory of new Set(locations.map((location) => location.directory))) {
        lifetime.signal.throwIfAborted()
        const dashboard = createDashboardContext({
          client: () => connection,
          signal: lifetime.signal,
          observationDirectory: () => directory,
        })
        try {
          const registry = await dashboard.scope(all)
          lifetime.signal.throwIfAborted()
          setEndpoint({
            directory,
            server: serverID,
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
      if (!lifetime.signal.aborted) setError(cause)
    })
  })
  createEffect(() => {
    const selected = endpoint()
    const choice = target()
    setScope(undefined)
    setError(undefined)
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
        if (current) setError(cause)
      },
    )
  })
  return { endpoint, scope, client, error, refresh: () => setRevision((value) => value + 1) }
}
