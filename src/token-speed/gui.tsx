import { Plugin, Slot, Store, Style, bindPlugin, createKeyed } from "@opencode/plugin/gui"
import type { MountedSession } from "@opencode/plugin/gui"
import { Schema } from "effect"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { measure } from "./measurement.ts"
import type { Measurement, Snapshot, Status } from "./measurement.ts"
import { SettingLabel, settingLabelStyles } from "../settings-label.tsx"

/** The live rate refreshes four times a second, and only while a request is live. */
const TICK_MS = 250

export const TokenSpeedSettings = Schema.Struct({ enabled: Schema.Boolean })
export type TokenSpeed = typeof TokenSpeedSettings.Type
export const tokenSpeedDefaults: TokenSpeed = { enabled: false }

export const tokenSpeedStores = {
  tokenSpeed: Store.global(TokenSpeedSettings, tokenSpeedDefaults),
}

type Setup = Parameters<Plugin.Setup>[0]
type TokenSpeedStore = {
  readonly value: TokenSpeed | undefined
  set(value: TokenSpeed): void
}

const statusWords: Record<Status, string> = {
  waiting: "Waiting",
  streaming: "Generating",
  tools: "Running tools",
  done: "Done",
  interrupted: "Interrupted",
  failed: "Failed",
  disconnected: "Disconnected",
  unavailable: "Unavailable",
}

const count = (value: number | undefined) => (value === undefined ? "—" : String(Math.round(value)))

/** The header number and the tooltip lines of one measurement. English only, plain numbers.
 *  `status` is the live status: while a frozen measurement is shown, it explains the gap.
 *  Without a measurement yet the readout starts at a plain 0, so the header keeps its slot. */
function present(value: Measurement | undefined, status: Status, compact: boolean) {
  const number =
    value === undefined || value.rate === undefined ? "0" : value.rate.toFixed(compact ? 0 : 1)
  const lines =
    value === undefined
      ? [statusWords[status], "No measured request yet"]
      : [
          statusWords[status],
          `Output ${count(value.output)} · reasoning ${count(value.reasoning)} · total ${count(value.total)}`,
          ...(value.duration === undefined ? [] : [`Duration ${value.duration.toFixed(1)} s`]),
          value.approximate
            ? "Estimated from text: about 4 Unicode characters per token"
            : "Provider counters",
          "Includes the wait before the first token; excludes tool execution",
        ]
  return {
    number,
    title: value?.model ? `Token speed · ${value.model}` : "Token speed",
    lines,
  }
}

/**
 * Registers the session-header token-speed readout and returns the settings section for the
 * LAZERS settings page. The readout is off by default; while it is off, or the window is hidden,
 * or the timeline is not the active one, no clock runs.
 */
export function setupTokenSpeed(ctx: Setup, store: TokenSpeedStore, settingsPage = "lazers") {
  const enabled = () => store.value?.enabled ?? false
  const Ui = ctx.ui
  const [visible, setVisible] = createSignal(document.visibilityState !== "hidden")
  const onVisibility = () => setVisible(document.visibilityState !== "hidden")
  document.addEventListener("visibilitychange", onVisibility)
  onCleanup(() => document.removeEventListener("visibilitychange", onVisibility))

  const Header = bindPlugin(
    (props: { active: boolean; compact: boolean; session: MountedSession }) => {
      // The host's synced store is reactive: these reads re-run when it publishes message
      // updates, so the measurement needs no polling of its own — only a clock for the elapsed
      // axis while a request is live. The client and data are read fresh from the session on
      // every use, as the host contract requires: a restarted server gets a new controller
      // under the same id.
      const [now, setNow] = createSignal(Date.now())
      const measurement = createMemo(() => {
        const session = props.session
        const data = session.server.data
        const snapshot: Snapshot = {
          server: session.server.id,
          session: session.id,
          connected: session.server.connected,
          running: data.session.status(session.id) === "running",
          messages: data.session.message.list(session.id),
        }
        return measure(snapshot, Math.max(now(), Date.now()))
      })
      createKeyed(
        () => {
          const value = measurement()
          return (
            enabled() &&
            props.active &&
            visible() &&
            (value.status === "streaming" || value.status === "waiting")
          )
        },
        () => {
          setNow(Date.now())
          const timer = setInterval(() => setNow(Date.now()), TICK_MS)
          onCleanup(() => clearInterval(timer))
        },
      )
      // A gap without a live request — a new prompt before its reply, a disconnect — must not
      // drop the readout: hold the last measurement that carried a rate, keyed to its session,
      // and keep showing it until the next one arrives.
      const [held, setHeld] = createSignal<{ key: string; value: Measurement }>()
      createEffect(() => {
        const value = measurement()
        if (value.rate !== undefined) setHeld({ key: props.session.key, value })
      })
      const view = createMemo(() => {
        const current = measurement()
        if (current.rate !== undefined) return present(current, current.status, props.compact)
        const previous = held()
        if (previous && previous.key === props.session.key)
          return present(previous.value, current.status, props.compact)
        return present(undefined, current.status, props.compact)
      })
      return (
        <Show when={enabled()}>
          <Ui.Tooltip
            value={
              <div class="lazers-speed-tooltip">
                <div>{view().title}</div>
                <For each={view().lines}>{(line) => <div>{line}</div>}</For>
              </div>
            }
          >
            <button
              type="button"
              class="lazers-speed"
              aria-label={`${view().title}: ${view().number} tokens per second. Open LAZERS settings.`}
              onClick={() => ctx.layout.settings(settingsPage)}
            >
              {/* No reserved width: the readout is compact while idle (a plain 0) and its width
                  follows the number. The estimate's ≈ is given up for space; the tooltip names
                  the measurement source. */}
              {view().number}
              {" tok/s"}
            </button>
          </Ui.Tooltip>
        </Show>
      )
    },
  )
  ctx.add(Slot, {
    at: "session.header",
    render: (input) => (
      <Header active={input.active} compact={input.compact} session={input.session} />
    ),
  })

  const Section = bindPlugin(() => (
    <Ui.SettingsSection title="Token speed">
      <Ui.SettingsRow
        title={
          <SettingLabel
            name="Show token speed"
            hint="the latest request's rate in the session header · off by default"
          />
        }
      >
        <Ui.Switch
          label="Show token speed"
          hideLabel
          checked={enabled()}
          onChange={(value) => store.set({ enabled: value })}
        />
      </Ui.SettingsRow>
    </Ui.SettingsSection>
  ))
  ctx.add(Style, tokenSpeedStyles)
  return Section
}

const tokenSpeedStyles = `
${settingLabelStyles}
.lazers-speed { display:inline-flex; align-items:center; flex-shrink:0; height:26px; padding:0 7px; border:0; border-radius:6px; background:transparent; color:var(--text-base); font:inherit; font-size:12px; font-variant-numeric:tabular-nums; white-space:nowrap; cursor:pointer; }
.lazers-speed:hover { background:var(--surface-base-hover); }
.lazers-speed:focus-visible { outline:2px solid var(--text-base); outline-offset:-2px; }
.lazers-speed-tooltip { display:grid; gap:4px; max-width:38ch; white-space:normal; overflow-wrap:anywhere; text-align:left; }
.lazers-speed-tooltip > :first-child { color:var(--text-strong); }
`
