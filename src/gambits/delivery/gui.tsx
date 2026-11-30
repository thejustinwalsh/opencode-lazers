import type { Plugin } from "@opencode/plugin/gui"
import { Show, createSignal, onCleanup } from "solid-js"
import { Gambits } from "../contract.ts"
import { GambitHistory } from "./history-gui.tsx"

/** Separate Gambits disclosure; no Tasks dashboard or Settings-owner changes. */
export function GambitDeliveryControls(props: {
  context: Parameters<Plugin.Setup>[0]
  policy: { enabled: boolean; trials: boolean } | undefined
  refresh: () => Promise<void>
}) {
  const Ui = props.context.ui
  const [error, setError] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [open, setOpen] = createSignal(false)
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())
  const isCurrentSession = (session: ReturnType<typeof props.context.sessions.current>) =>
    !lifetime.signal.aborted && props.context.sessions.current() === session
  const configure = async (policy: { enabled: boolean; trials: boolean }) => {
    const session = props.context.sessions.current()
    if (!session?.location || busy()) return
    setBusy(true)
    try {
      const result = await session.server.client.rpc(Gambits).setDeliveryPolicy(
        { sessionID: session.id, ...policy },
        {
          location: { directory: session.location.directory },
          signal: AbortSignal.any([
            props.context.signal,
            lifetime.signal,
            AbortSignal.timeout(30_000),
          ]),
        },
      )
      if (!isCurrentSession(session)) return
      if (!result.ok) throw new Error(result.message)
      await props.refresh()
      setError("")
    } catch (cause) {
      if (isCurrentSession(session)) setError(String(cause))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Ui.SettingsRow
        title="Task guidance"
        description="Optional delivery and interleaved candidate trials. Disabling delivery preserves history; research policy is separate."
      >
        <Ui.Button
          size="small"
          disabled={busy() || !props.policy}
          onClick={() =>
            void configure({
              enabled: !props.policy?.enabled,
              trials: props.policy?.trials ?? true,
            })
          }
        >
          {props.policy?.enabled ? "Disable delivery" : "Enable delivery"}
        </Ui.Button>
        <Ui.Button
          size="small"
          disabled={busy() || !props.policy}
          onClick={() =>
            void configure({
              enabled: props.policy?.enabled ?? true,
              trials: !props.policy?.trials,
            })
          }
        >
          {props.policy?.trials ? "Disable trials" : "Enable trials"}
        </Ui.Button>
      </Ui.SettingsRow>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
      <details onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary>Delivered guidance and outcome links</summary>
        <p class="lazers-settings-hint">
          Rescue is observational; concurrent interventions are confounded. Missing usage/cost is
          unresolved, not zero. These records do not establish benefit.
        </p>
        <Show when={open()}>
          <Show when={props.context.sessions.current()} keyed>
            {(session) => <GambitHistory context={props.context} session={session} />}
          </Show>
        </Show>
      </details>
    </>
  )
}
