import { Command, Style, TitlebarItem } from "@opencode/plugin/gui"
import type {
  Command as CommandEntry,
  Dialogs,
  SetupContext,
  TitlebarItem as TitlebarEntry,
  Ui,
} from "@opencode/plugin/gui"
import { createRoot } from "solid-js"
import { render } from "solid-js/web"
import { setupDashboard } from "../../src/dashboard/registration.tsx"
import { detailsPaneStyles } from "../../src/details-pane.css.ts"
import radarStyles from "../../src/radar/panel.css?inline"
import { NativeDialog } from "./native-dialog.tsx"

/** Browser fixture for the public host seam: deferred mount, dialog chrome and disposal. */
export function mountDashboard(container: HTMLElement, baselineCss?: string) {
  let mount: (() => void) | undefined
  let unmount: (() => void) | undefined
  let command!: CommandEntry
  let titlebar!: TitlebarEntry
  const counts = { opens: 0, closes: 0 }
  const styles = container.ownerDocument.createElement("style")
  styles.textContent = detailsPaneStyles + radarStyles
  container.before(styles)
  const close = () => {
    counts.closes++
    mount = undefined
    unmount?.()
    unmount = undefined
  }
  const open: Dialogs["open"] = (content) => {
    counts.opens++
    const handle = { close }
    mount = () => {
      mount = undefined
      unmount = render(() => content(handle), container)
    }
    return handle
  }
  const ui: Pick<Ui, "Dialog" | "Icon"> = {
    Dialog: (props) => (
      <NativeDialog
        {...props}
        id="dashboard"
        close={close}
        description={
          baselineCss ? "Layout preview · sample data, not live activity" : props.description
        }
      />
    ),
    // Dashboard's only Ui.Icon is the DetailsPane chevron.
    Icon: () => (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="m4 6 4 4 4-4" stroke="currentColor" />
      </svg>
    ),
  }
  const dispose = createRoot((dispose) => {
    setupDashboard({
      add: (kind: unknown, value: unknown) => {
        if (kind === Command) command = value as CommandEntry
        if (kind === TitlebarItem) titlebar = value as TitlebarEntry
        if (kind === Style) styles.textContent += baselineCss ?? String(value)
      },
      dialogs: { open },
      ui,
      get sessions() {
        throw new Error("Dashboard must not request a session")
      },
    } as unknown as SetupContext<unknown>)
    return dispose
  })
  return {
    command,
    titlebar,
    counts,
    show: () => mount?.(),
    dispose: () => {
      dispose()
      styles.remove()
    },
  }
}
