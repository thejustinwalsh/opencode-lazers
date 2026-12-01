import { createComponent, createRoot, createSignal } from "solid-js"
import { render } from "solid-js/web"
import { PluginContext } from "../../node_modules/@opencode/plugin/dist/gui/internal.js"
import { createDashboardTasksBinding } from "../../src/tasks/dashboard-binding.ts"
import { TasksSurface } from "../../src/tasks/panel.tsx"
import { createDashboardContext } from "../../src/dashboard/context.ts"
import type { OperatorScope } from "../../src/projects/operator-access.ts"
import type { OpenCodeClient } from "@opencode/client/promise"
import { createReactiveStore, createTestUI } from "../models-panel/fixtures/dom-host.ts"
import css from "../../src/tasks/panel.css?inline"

export function mount(input: {
  client: OpenCodeClient
  scope: OperatorScope
  observationDirectory: string
  container: HTMLElement
}) {
  return createRoot((disposeRoot) => {
    const [client, setClient] = createSignal(input.client)
    const [scope, setScope] = createSignal(input.scope)
    const [visible, setVisible] = createSignal(true)
    const abort = new AbortController()
    const store = createReactiveStore({ views: {}, states: {} })
    const dashboard = createDashboardContext({
      client,
      signal: abort.signal,
      observationDirectory: () => input.observationDirectory,
      preferences: {
        split: 0.5,
        selected: "",
        detailOpen: true,
        detailSize: 0.5,
        flow: { kind: "all" },
      } as never,
    })
    const navigation: unknown[] = []
    const binding = createDashboardTasksBinding({
      client,
      scope,
      visible,
      server: () => "server",
      observationDirectory: () => input.observationDirectory,
      online: () => true,
      error: () => undefined,
      dashboard,
      store: store as never,
      navigation: {
        session: (id) => {
          navigation.push(id)
        },
        source: async (source, task) => {
          navigation.push({ source, task: task.id })
        },
        trajectory: (target) => {
          navigation.push(target)
        },
        radar: (target) => {
          navigation.push(target)
        },
      },
    })
    const ui = createTestUI()
    const ctx = {
      id: "lazers",
      ui: {
        ...ui,
        Markdown: (props: { text: string }) => {
          const element = document.createElement("span")
          element.textContent = props.text
          return element
        },
      },
      appearance: { mode: () => "dark", font: () => "monospace" },
      system: { copy: async () => {} },
    }
    // Intentionally no SessionRef, screen, usePanel, or PanelContext.
    const style = document.createElement("style")
    style.textContent = css
    document.head.append(style)
    const dispose = render(
      () =>
        createComponent(PluginContext.Provider, {
          value: ctx as never,
          get children() {
            return <TasksSurface ctx={ctx as never} binding={binding} />
          },
        }),
      input.container,
    )
    return {
      setScope,
      setClient,
      setVisible,
      store,
      binding,
      navigation,
      dispose() {
        abort.abort()
        dispose()
        disposeRoot()
        style.remove()
      },
    }
  })
}
