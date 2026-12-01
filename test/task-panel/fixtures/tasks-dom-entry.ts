import { createComponent, createRoot, createSignal } from "solid-js"
import { createStore } from "solid-js/store"
import { createTaskList } from "../../../src/tasks/panel-streams.ts"
import type { StreamsTransport } from "../../../src/streams/gui.ts"
import { render } from "solid-js/web"
import { LinkHandler, Panel } from "@opencode/plugin/gui"
import type { Panel as PanelContribution } from "@opencode/plugin/gui"
import {
  PanelContext,
  PluginContext,
} from "../../../node_modules/@opencode/plugin/dist/gui/internal.js"

export { default as gui } from "../../../src/gui.tsx"
export {
  createReactiveStore,
  createTestUI,
  registryTokens,
  setupGui,
} from "../../models-panel/fixtures/dom-host.ts"
export { LinkHandler }
/** The bundle's own Solid signal, for reactive host fixtures (a session whose fields update). */
export { createSignal }

/** Resize the actual Tasks window independently of the browser layout shim. */
export function taskListHarness(
  transport: StreamsTransport,
  project: string,
  sessionID: string,
  startAt: string,
) {
  return createRoot((dispose) => {
    const [fit, setFit] = createSignal(20)
    const list = createTaskList({
      transport,
      project,
      scope: { kind: "session", sessionID },
      search: () => "",
      state: () => "open",
      fit,
      expanded: () => new Set<string>(),
      startAt,
    })
    return { list, setFit, dispose }
  })
}

export function taskPanelRegistration(registrations: Array<{ token: unknown; value: unknown }>) {
  return registrations.find(
    (entry) => entry.token === Panel && (entry.value as { id?: string }).id === "tasks",
  )?.value as PanelContribution | undefined
}

export function mountTaskPanel(
  panel: PanelContribution,
  context: unknown,
  session: unknown,
  container: HTMLElement,
  screen: unknown = {},
) {
  const [visible, setVisible] = createSignal(true)
  const [currentSession, setSession] = createStore(session as { server: { client: unknown } })
  const frame = {
    visible,
    present: visible,
    placement: () => "side" as const,
    reserve: () => false,
    animate: () => false,
    sidebar: {
      opened: () => false,
      width: () => 0,
      transition: () => false,
      resize: () => {},
      toggle: () => {},
    },
    open: () => ["tasks"],
  }
  const dispose = render(
    () =>
      createComponent(PluginContext.Provider, {
        value: context as never,
        get children() {
          return createComponent(PanelContext.Provider, {
            value: frame as never,
            get children() {
              return panel.render({
                tab: { id: "tasks", title: "Tasks", closable: "hover", label: () => null },
                session: currentSession,
                screen,
              } as never)
            },
          })
        },
      }),
    container,
  )
  return {
    dispose,
    visible,
    setVisible,
    setClient: (client: unknown) =>
      setSession("server", () => ({ ...currentSession.server, client })),
    updateServer: () => setSession("server", (server) => ({ ...server })),
  }
}
