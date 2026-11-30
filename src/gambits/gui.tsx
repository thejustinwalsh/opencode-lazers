import { Plugin, Style, bindPlugin } from "@opencode/plugin/gui"
import { createSignal, onCleanup, onMount, Show } from "solid-js"
import { SettingLabel } from "../settings-label.tsx"
import { Gambits } from "./contract.ts"

const POLL_MS = 5_000
const REQUEST_MS = 15_000
type CurrentSession = NonNullable<ReturnType<Parameters<Plugin.Setup>[0]["sessions"]["current"]>>
type GambitContext = Parameters<Plugin.Setup>[0]

/**
 * A small settings section over the registered Gambits API. It never starts work on mount; only
 * the Initialize, Retry, Review now and interval controls can change the project state.
 */
export function setupGambits(ctx: Parameters<Plugin.Setup>[0]) {
  ctx.add(Style, gambitStyles)
  return bindPlugin(() => <GambitPanel context={ctx} />)
}

function createGambitController(ctx: GambitContext) {
  const [status, setStatus] = createSignal<Awaited<ReturnType<typeof read>> | undefined>()
  const [busy, setBusy] = createSignal("")
  const [error, setError] = createSignal("")
  const [notice, setNotice] = createSignal("")
  const signal = () => AbortSignal.any([ctx.signal, AbortSignal.timeout(REQUEST_MS)])
  const options = (session: CurrentSession) =>
    session.location
      ? { location: { directory: session.location.directory }, signal: signal() }
      : undefined

  async function read() {
    const session = ctx.sessions.current()
    if (!session?.location) return undefined
    return session.server.client.rpc(Gambits).read({ sessionID: session.id }, options(session)!)
  }

  const refresh = async () => {
    try {
      setStatus(await read())
      setError("")
    } catch (cause) {
      if (!ctx.signal.aborted) setError(`Gambit status is unavailable: ${String(cause)}`)
    }
  }
  const perform = async (
    name: "initialize" | "retry" | "reviewNow" | "setReviewInterval",
    run: (session: CurrentSession) => Promise<unknown>,
  ) => {
    const session = ctx.sessions.current()
    if (!session?.location || busy()) return
    setBusy(name)
    setError("")
    setNotice("")
    try {
      const result = await run(session)
      if (isRefusal(result)) setError(String(result.message))
      else setNotice("Gambit settings updated.")
      await refresh()
    } catch (cause) {
      if (!ctx.signal.aborted) setError(`Could not ${name}: ${String(cause)}`)
    } finally {
      setBusy("")
    }
  }
  const initialize = () =>
    perform("initialize", async (session) =>
      session.server.client.rpc(Gambits).initialize({ sessionID: session.id }, options(session)!),
    )
  const retry = () =>
    perform("retry", async (session) =>
      session.server.client.rpc(Gambits).retry({ sessionID: session.id }, options(session)!),
    )
  const reviewNow = () =>
    perform("reviewNow", async (session) =>
      session.server.client.rpc(Gambits).reviewNow({ sessionID: session.id }, options(session)!),
    )
  const setReviewInterval = (interval: "off" | "weekly") =>
    perform("setReviewInterval", async (session) =>
      session.server.client
        .rpc(Gambits)
        .setReviewInterval({ sessionID: session.id, interval }, options(session)!),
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
  onMount(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), POLL_MS)
    onCleanup(() => clearInterval(timer))
  })
  return {
    status,
    busy,
    error,
    notice,
    refresh,
    initialize,
    retry,
    reviewNow,
    setReviewInterval,
    progress,
  }
}

type GambitController = ReturnType<typeof createGambitController>

function isRefusal(result: unknown): result is { ok: false; message: string } {
  return (
    typeof result === "object" &&
    result !== null &&
    "ok" in result &&
    result.ok === false &&
    "message" in result
  )
}

function GambitPanel(props: { context: GambitContext }) {
  const Ui = props.context.ui
  const controller = createGambitController(props.context)
  return (
    <Ui.SettingsSection title="Gambits" footer={<GambitFooter controller={controller} />}>
      <GambitInventoryRow context={props.context} controller={controller} />
      <GambitResearchControls context={props.context} controller={controller} />
    </Ui.SettingsSection>
  )
}

function GambitFooter(props: { controller: GambitController }) {
  const { status, error, notice, progress } = props.controller
  return (
    <>
      <Show when={error()}>
        <p class="lazers-settings-hint" role="alert">
          {error()}
        </p>
      </Show>
      <Show when={notice()}>
        <p class="lazers-settings-hint" role="status" aria-live="polite">
          {notice()}
        </p>
      </Show>
      <p class="lazers-settings-hint" role="status" aria-live="polite">
        {progress()}
        {status()?.nextDueAt
          ? ` · next weekly review ${new Date(status()!.nextDueAt!).toLocaleDateString()}`
          : ""}
      </p>
      <p class="lazers-settings-hint">
        Research uses the configured Gambit Builder route and shared delegated-agent capacity.
        Initialization is explicit; weekly review starts only after initialization.
      </p>
    </>
  )
}

function GambitInventoryRow(props: { context: GambitContext; controller: GambitController }) {
  const Ui = props.context.ui
  const { status, busy, refresh } = props.controller
  const hasLocation = () => Boolean(props.context.sessions.current()?.location)
  return (
    <Ui.SettingsRow
      title={
        <SettingLabel
          name="Package-use inventory"
          hint={status()?.inventory?.workspaceDirectory ?? "Open a project session to read status"}
        />
      }
      description={
        status()?.inventory
          ? `${status()!.inventory!.packages.length} package uses · ${status()!.inventory!.unsupported.length} unsupported inputs · ${status()!.inventory!.coverage.scannedFiles} source files scanned`
          : "No project inventory is available yet."
      }
    >
      <Ui.Button
        size="small"
        disabled={!hasLocation() || Boolean(busy())}
        onClick={() => void refresh()}
      >
        Refresh
      </Ui.Button>
    </Ui.SettingsRow>
  )
}

function GambitResearchControls(props: { context: GambitContext; controller: GambitController }) {
  const Ui = props.context.ui
  const { busy, initialize, retry, reviewNow, setReviewInterval } = props.controller
  const disabled = () => !props.context.sessions.current()?.location || Boolean(busy())
  return (
    <Ui.SettingsRow title="Research controls">
      <div class="lazers-gambit-controls">
        <Ui.Button size="small" disabled={disabled()} onClick={() => void initialize()}>
          {busy() === "initialize" ? "Starting…" : "Initialize"}
        </Ui.Button>
        <Ui.Button size="small" disabled={disabled()} onClick={() => void retry()}>
          {busy() === "retry" ? "Retrying…" : "Retry"}
        </Ui.Button>
        <Ui.Button size="small" disabled={disabled()} onClick={() => void reviewNow()}>
          {busy() === "reviewNow" ? "Reviewing…" : "Review now"}
        </Ui.Button>
        <Ui.Button
          size="small"
          disabled={disabled()}
          onClick={() => void setReviewInterval("weekly")}
        >
          Weekly
        </Ui.Button>
        <Ui.Button size="small" disabled={disabled()} onClick={() => void setReviewInterval("off")}>
          Off
        </Ui.Button>
      </div>
    </Ui.SettingsRow>
  )
}

const gambitStyles = `
.lazers-gambit-controls { display:flex; gap:8px; flex-wrap:wrap; justify-content:flex-end; }
`
