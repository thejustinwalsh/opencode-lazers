import { Command, Style, TitlebarItem, bindPlugin } from "@opencode/plugin/gui"
import type { SetupContext } from "@opencode/plugin/gui"
import { onCleanup } from "solid-js"
import type { JSX } from "solid-js"
import { DashboardShell } from "./shell.tsx"
import { dashboardStores } from "./preferences.ts"
import type { DashboardOpeners } from "./navigation.ts"
import { taskStores } from "../tasks/panel.tsx"
import css from "./style.css?inline"

type DashboardSetup = SetupContext<{
  stores: typeof dashboardStores & Pick<typeof taskStores, "dashboardTaskView">
}>

export function setupDashboard(ctx: DashboardSetup, openers: DashboardOpeners) {
  const Body = bindPlugin((props: { dismiss(): void }) => (
    <DashboardShell
      ctx={ctx}
      store={ctx.stores.dashboardView}
      taskStore={ctx.stores.dashboardTaskView}
      openers={openers}
      dismiss={props.dismiss}
    />
  ))
  registerDashboardLauncher(ctx, "Live project activity", (dismiss) => <Body dismiss={dismiss} />)
}

export function registerDashboardLauncher(
  ctx: Pick<SetupContext<unknown>, "add" | "dialogs" | "ui">,
  description: string,
  render: (dismiss: () => void) => JSX.Element,
) {
  let dialog: ReturnType<typeof ctx.dialogs.open> | undefined
  let disposed = false
  const open = () => {
    if (dialog || disposed) return
    dialog = ctx.dialogs.open((handle) => {
      onCleanup(() => {
        dialog = undefined
      })
      return (
        <ctx.ui.Dialog title="LAZERS Dashboard" description={description} size="x-large">
          {render(() => handle.close())}
        </ctx.ui.Dialog>
      )
    })
  }
  ctx.add(Style, css)
  ctx.add(TitlebarItem, { id: "dashboard", label: "Dashboard", icon: "eye", run: open })
  ctx.add(Command, {
    id: "dashboard.open",
    title: "Open LAZERS Dashboard",
    section: "general",
    run: open,
  })
  onCleanup(() => {
    disposed = true
    dialog?.close()
    dialog = undefined
  })
}
