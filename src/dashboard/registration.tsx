import { Command, Style, TitlebarItem } from "@opencode/plugin/gui"
import type { SetupContext } from "@opencode/plugin/gui"
import { onCleanup } from "solid-js"
import { DashboardShell } from "./shell.tsx"
import type { FlowSelection } from "../radar/flow-model.ts"
import css from "./style.css?inline"
import { createDashboardContext, Dashboard } from "./context.ts"

export function setupDashboard(
  ctx: Pick<SetupContext<unknown>, "add" | "dialogs" | "ui" | "client" | "signal" | "provide">,
) {
  const preferences: {
    split: number
    selected: string
    detailOpen: boolean
    detailSize: number
    flow: FlowSelection
  } = { split: 55, selected: "one", detailOpen: false, detailSize: 0.4, flow: null }
  ctx.provide(
    Dashboard,
    createDashboardContext({
      client: () => ctx.client,
      signal: ctx.signal,
      preferences,
    }),
  )
  let dialog: ReturnType<typeof ctx.dialogs.open> | undefined
  let disposed = false
  const open = () => {
    if (dialog || disposed) return
    dialog = ctx.dialogs.open(() => {
      onCleanup(() => {
        dialog = undefined
      })
      return (
        <ctx.ui.Dialog title="LAZERS Dashboard" description="Sample data" size="x-large">
          <DashboardShell ui={ctx.ui} preferences={preferences} />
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
