import { createComponent, createRoot } from "solid-js"
import type { JSX } from "solid-js"
import { render } from "solid-js/web"
import { PluginContext } from "../../node_modules/@opencode/plugin/dist/gui/internal.js"
import { setupAgents } from "../../src/agents/gui/section.tsx"

export function mount(root: HTMLElement) {
  const writes: Record<string, unknown>[] = []
  let revision = 1
  let supplement: string | null = "saved"
  const view = () => ({
    projectKey: "p",
    agentID: "custom",
    revision,
    packagedBase: "packaged",
    nativeSystem: "native",
    nativeProvenance: { kind: "agent-registry", description: "Registry, no file" },
    supplement,
    effectiveInstructions: `packaged\nnative\n${supplement ?? ""}`,
  })
  const client = {
    agent: {
      list: async () => ({
        data: [{ id: "custom", name: "Custom", mode: "subagent", hidden: false }],
      }),
    },
    rpc: () => ({
      setupStatus: async () => ({ ok: true, key: "p", code: "PRJ" }),
      agentInstructions: async () => ({ ok: true, view: view() }),
      setAgentInstructions: async (input: {
        expectedRevision: number
        instructions: string | null
      }) => {
        writes.push(input)
        if (input.expectedRevision !== revision)
          return { ok: false, refusal: "REVISION_CONFLICT", message: "Conflict", current: view() }
        supplement = input.instructions
        revision++
        return { ok: true, view: view() }
      },
    }),
  }
  const session = { id: "s", server: { id: "server", client }, location: { directory: "/repo" } }
  const ctx = {
    id: "lazers",
    signal: new AbortController().signal,
    sessions: { current: () => session },
    layout: { open: () => {} },
    ui: {
      SettingsSection: (props: { children: JSX.Element }) => <section>{props.children}</section>,
      SettingsRow: (props: {
        title: JSX.Element
        description?: JSX.Element
        children?: JSX.Element
      }) => (
        <div data-row>
          <h3>{props.title}</h3>
          {props.description}
          {props.children}
        </div>
      ),
      Select: (props: {
        label: string
        value: string
        options: { value: string; label: string }[]
        onChange(value: string): void
      }) => (
        <select
          aria-label={props.label}
          value={props.value}
          onChange={(event) => props.onChange(event.currentTarget.value)}
        >
          {props.options.map((option) => (
            <option value={option.value}>{option.label}</option>
          ))}
        </select>
      ),
      Button: (props: { children: JSX.Element; onClick(): void; disabled?: boolean }) => (
        <button disabled={props.disabled} onClick={props.onClick}>
          {props.children}
        </button>
      ),
    },
  }
  let Section!: ReturnType<typeof setupAgents>
  const setupDispose = createRoot((dispose) => {
    createComponent(PluginContext.Provider, {
      value: ctx as never,
      get children() {
        Section = setupAgents(ctx as never)
        return null
      },
    })
    return dispose
  })
  const dispose = render(
    () =>
      createComponent(PluginContext.Provider, {
        value: ctx as never,
        get children() {
          return <Section />
        },
      }),
    root,
  )
  return {
    writes,
    conflict() {
      revision++
    },
    dispose() {
      dispose()
      setupDispose()
    },
  }
}
