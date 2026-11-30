import { Plugin, Style, bindPlugin } from "@opencode/plugin/gui"
import { Show } from "solid-js"
import { SettingLabel } from "../settings-label.tsx"
import { createGambitController } from "./gui-controller.ts"
import { GambitDeliveryControls } from "./delivery/gui.tsx"

type GambitContext = Parameters<Plugin.Setup>[0]

/**
 * A small settings section over the registered Gambits API. It never starts work on mount; only
 * the Initialize, Retry, Review now and interval controls can change the project state.
 */
export function setupGambits(ctx: Parameters<Plugin.Setup>[0]) {
  ctx.add(Style, gambitStyles)
  return bindPlugin(() => <GambitPanel context={ctx} />)
}

type GambitController = ReturnType<typeof createGambitController>

function GambitPanel(props: { context: GambitContext }) {
  const Ui = props.context.ui
  const controller = createGambitController(props.context)
  return (
    <Ui.SettingsSection title="Gambits" footer={<GambitFooter controller={controller} />}>
      <GambitInventoryRow context={props.context} controller={controller} />
      <GambitResearchControls context={props.context} controller={controller} />
      <GambitDeliveryControls
        context={props.context}
        policy={controller.status()?.deliveryPolicy}
        refresh={controller.refresh}
      />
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
