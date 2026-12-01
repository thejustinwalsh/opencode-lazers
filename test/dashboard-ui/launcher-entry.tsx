import { Command, type SetupContext, type Ui } from "@opencode/plugin/gui"
import type { OpenCodeClient } from "@opencode/client/promise"
import { createComponent, createRoot, createSignal } from "solid-js"
import { Schema } from "effect"
import { render } from "solid-js/web"
import { PluginContext } from "../../node_modules/@opencode/plugin/dist/gui/internal.js"
import { setupDashboard } from "../../src/dashboard/registration.tsx"
import { dashboardStores, type DashboardStore } from "../../src/dashboard/preferences.ts"
import { createReactiveStore, createTestUI } from "../models-panel/fixtures/dom-host.ts"
import { NativeDialog } from "../dashboard-shell/native-dialog.tsx"

export function mountLauncher(
  container: HTMLElement,
  client: OpenCodeClient,
  saved = JSON.stringify(dashboardStores.dashboardView.initial),
  taskState = '{"views":{},"states":{}}',
  revealDirectory?: string,
) {
  let command!: Command
  let disposeDialog: (() => void) | undefined
  const launch = createRoot((dispose) => {
    const dashboardView = createReactiveStore<DashboardStore["value"]>(
      Schema.decodeUnknownSync(dashboardStores.dashboardView.schema)(JSON.parse(saved)),
    )
    const dashboardTaskView = createReactiveStore(JSON.parse(taskState))
    const invocations: unknown[] = []
    const openers = {
      trajectory: (_session: unknown, target: unknown) => invocations.push(["trajectory", target]),
      review: (_session: unknown, target: unknown) => invocations.push(["review", target]),
      plan: (_session: unknown, id: unknown) => invocations.push(["plan", id]),
    }
    const styles = document.createElement("style")
    document.head.append(styles)
    const close = () => {
      disposeDialog?.()
      disposeDialog = undefined
    }
    const locationListeners = new Set<(event: { location: { directory: string } }) => void>()
    const [connected, setConnected] = createSignal(true)
    const server = {
      id: "sidecar",
      name: "Local OpenCode",
      builtin: true,
      compatible: true,
      get connected() {
        return connected()
      },
      local: true,
      client,
      data: {
        on: (type: string, handler: (event: { location: { directory: string } }) => void) => {
          if (type === "location.shutdown") locationListeners.add(handler)
          return () => locationListeners.delete(handler)
        },
      },
    }
    const [opened, setOpened] = createSignal<{
      id: string
      server: typeof server
      location: { directory: string }
    }>()
    const ctx = {
      id: "lazers",
      get client(): never {
        throw new Error("Dashboard must use an authenticated ServerRef")
      },
      servers: { list: () => [server.id], get: () => server },
      stores: { dashboardView, dashboardTaskView },
      ui: {
        ...createTestUI(),
        Dialog: (props: Parameters<Ui["Dialog"]>[0]) => (
          <NativeDialog {...props} id="live-dashboard" close={close} />
        ),
        Markdown: (props: { text: string }) => <span>{props.text}</span>,
        Loader: () => <span>Loading</span>,
      },
      appearance: { mode: () => "dark", font: () => "monospace" },
      add: (kind: unknown, value: unknown) => {
        if (kind === Command) command = value as Command
        if (typeof value === "string") styles.append(value)
      },
      dialogs: {
        open: (body: Parameters<SetupContext<unknown>["dialogs"]["open"]>[0]) => {
          const handle = { close }
          disposeDialog = render(
            () =>
              createComponent(PluginContext.Provider, {
                value: ctx as never,
                get children() {
                  return body(handle)
                },
              }),
            container,
          )
          return handle
        },
      },
      sessions: { list: () => (opened() ? [opened()] : []), current: opened },
      screen: { current: () => undefined },
      tabs: {
        open: (target: { id: string }) => {
          invocations.push(["session", target])
          if (revealDirectory)
            setOpened({ id: target.id, server, location: { directory: revealDirectory } })
        },
      },
      layout: {},
      system: { copy: async () => {} },
      toast: { show: (value: unknown) => invocations.push(["toast", value]) },
    }
    createComponent(PluginContext.Provider, {
      value: ctx as never,
      get children() {
        setupDashboard(ctx as never, openers)
        return undefined
      },
    })
    return {
      close,
      invocations,
      setConnected,
      locationShutdown: (directory: string) => {
        for (const listener of [...locationListeners]) listener({ location: { directory } })
      },
      dashboardState: () => JSON.stringify(dashboardView.snapshot()),
      taskState: () => JSON.stringify(dashboardTaskView.snapshot()),
      dispose: () => {
        dispose()
        styles.remove()
      },
    }
  })
  return { ...launch, open: () => command.run?.({} as never) }
}
