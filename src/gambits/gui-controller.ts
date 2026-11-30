import type { Plugin } from "@opencode/plugin/gui"
import { createEffect, createSignal, onCleanup, onMount } from "solid-js"
import { Gambits } from "./contract.ts"

const POLL_MS = 5_000
const REQUEST_MS = 15_000
type CurrentSession = NonNullable<ReturnType<Parameters<Plugin.Setup>[0]["sessions"]["current"]>>

export function createGambitController(ctx: Parameters<Plugin.Setup>[0]) {
  const [status, setStatus] = createSignal<Awaited<ReturnType<typeof read>> | undefined>()
  const [busy, setBusy] = createSignal("")
  const [actionError, setError] = createSignal("")
  const [readError, setReadError] = createSignal("")
  const [notice, setNotice] = createSignal("")
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())
  const signal = () =>
    AbortSignal.any([ctx.signal, lifetime.signal, AbortSignal.timeout(REQUEST_MS)])
  const key = (session: CurrentSession | undefined) =>
    session ? `${session.server.id}\0${session.id}\0${session.location?.directory}` : ""
  const stillHere = (requested: string) =>
    !ctx.signal.aborted && !lifetime.signal.aborted && requested === key(ctx.sessions.current())
  const options = (session: CurrentSession) => ({
    location: { directory: session.location!.directory },
    signal: signal(),
  })

  async function read() {
    const session = ctx.sessions.current()
    if (!session?.location) return undefined
    return session.server.client.rpc(Gambits).read({ sessionID: session.id }, options(session))
  }
  const refresh = async () => {
    const requested = key(ctx.sessions.current())
    try {
      const result = await read()
      if (!stillHere(requested)) return
      setStatus(result)
      setReadError("")
    } catch (cause) {
      if (stillHere(requested)) setReadError(`Gambit status is unavailable: ${String(cause)}`)
    }
  }
  const perform = async (
    name: "initialize" | "retry" | "reviewNow" | "setReviewInterval",
    run: (session: CurrentSession) => Promise<unknown>,
  ) => {
    const session = ctx.sessions.current()
    if (!session?.location || busy()) return
    const requested = key(session)
    setBusy(name)
    setError("")
    setNotice("")
    try {
      const result = await run(session)
      if (!stillHere(requested)) return
      if (isRefusal(result)) setError(result.message)
      else setNotice("Gambit settings updated.")
      await refresh()
    } catch (cause) {
      if (stillHere(requested)) setError(`Could not ${name}: ${String(cause)}`)
    } finally {
      setBusy("")
    }
  }
  const initialize = () =>
    perform("initialize", (session) =>
      session.server.client.rpc(Gambits).initialize({ sessionID: session.id }, options(session)),
    )
  const retry = () =>
    perform("retry", (session) =>
      session.server.client.rpc(Gambits).retry({ sessionID: session.id }, options(session)),
    )
  const reviewNow = () =>
    perform("reviewNow", (session) =>
      session.server.client.rpc(Gambits).reviewNow({ sessionID: session.id }, options(session)),
    )
  const setReviewInterval = (interval: "off" | "weekly") =>
    perform("setReviewInterval", (session) =>
      session.server.client
        .rpc(Gambits)
        .setReviewInterval({ sessionID: session.id, interval }, options(session)),
    )
  const progress = () => {
    const current = status()
    const run = current?.latestRun
    const resolved = current?.inventory?.packages.filter(
      (pkg) => pkg.versionStatus === "resolved",
    ).length
    if (run) return `${run.purpose} · ${run.state}${run.error ? ` · ${run.error}` : ""}`
    return current?.initializedAt
      ? `Initialized · ${resolved ?? 0} resolved package uses`
      : "Not initialized"
  }
  createEffect(() => {
    key(ctx.sessions.current())
    setStatus(undefined)
    setReadError("")
    setError("")
    setNotice("")
    void refresh()
  })
  onMount(() => {
    const timer = setInterval(() => void refresh(), POLL_MS)
    onCleanup(() => clearInterval(timer))
  })
  return {
    status,
    busy,
    error: () => actionError() || readError(),
    notice,
    refresh,
    initialize,
    retry,
    reviewNow,
    setReviewInterval,
    progress,
  }
}

function isRefusal(result: unknown): result is { ok: false; message: string } {
  return (
    typeof result === "object" &&
    result !== null &&
    "ok" in result &&
    result.ok === false &&
    "message" in result &&
    typeof result.message === "string"
  )
}
