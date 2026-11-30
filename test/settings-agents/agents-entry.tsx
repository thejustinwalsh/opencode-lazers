import { createComponent, createRoot, createSignal } from "solid-js"
import type { JSX } from "solid-js"
import { render } from "solid-js/web"
import { PluginContext } from "../../node_modules/@opencode/plugin/dist/gui/internal.js"
import { setupAgents } from "../../src/agents/gui/section.tsx"

export function mountAgents(
  root: HTMLElement,
  options?: { deferRead?: boolean; deferWrite?: boolean; normalizeClear?: boolean },
) {
  const writes: Record<string, unknown>[] = []
  let finishRead: (() => void) | undefined
  let finishWrite: (() => void) | undefined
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
    project: { list: async () => [{ id: "project", canonical: "/repo" }] },
    agent: {
      list: async (input: { location: { directory: string } }) => ({
        data:
          input.location.directory === "/repo"
            ? [{ id: "custom", name: "Custom", mode: "subagent", hidden: false }]
            : [],
      }),
    },
    rpc: () => ({
      setupStatus: async () => ({ ok: true, key: "p", code: "PRJ" }),
      agentInstructions: async () => {
        const snapshot = view()
        if (options?.deferRead)
          await new Promise<void>((resolve) => {
            finishRead = resolve
          })
        return { ok: true, view: snapshot }
      },
      setAgentInstructions: async (input: {
        expectedRevision: number
        instructions: string | null
      }) => {
        writes.push(input)
        if (options?.deferWrite)
          await new Promise<void>((resolve) => {
            finishWrite = resolve
          })
        if (input.expectedRevision !== revision)
          return { ok: false, refusal: "REVISION_CONFLICT", message: "Conflict", current: view() }
        supplement =
          options?.normalizeClear && !input.instructions?.trim() ? null : input.instructions
        revision++
        return { ok: true, view: view() }
      },
    }),
  }
  const session = {
    id: "s",
    server: { id: "server", client },
    location: { directory: "/repo.worktrees/worker" },
  }
  const otherView = () => ({ ...view(), projectKey: "q", supplement: "other", revision: 7 })
  const otherClient = {
    project: { list: async () => [{ id: "other-project", canonical: "/other" }] },
    agent: {
      list: async () => ({ data: [{ id: "custom", name: "Custom", mode: "subagent" }] }),
    },
    rpc: () => ({
      setupStatus: async () => ({ ok: true, key: "q", code: "OTHER" }),
      agentInstructions: async () => ({ ok: true, view: otherView() }),
      setAgentInstructions: async () => ({ ok: true, view: otherView() }),
    }),
  }
  const other = {
    id: "t",
    server: { id: "other-server", client: otherClient },
    location: { directory: "/other" },
  }
  const [current, setCurrent] = createSignal<typeof session>(session)
  const ctx = {
    id: "lazers",
    signal: new AbortController().signal,
    sessions: { current },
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
  const show = () =>
    render(
      () =>
        createComponent(PluginContext.Provider, {
          value: ctx as never,
          get children() {
            return <Section />
          },
        }),
      root,
    )
  let dispose = show()
  return {
    writes,
    finishRead() {
      finishRead?.()
    },
    finishWrite() {
      finishWrite?.()
    },
    switchProject(otherProject: boolean) {
      setCurrent(otherProject ? other : session)
    },
    reopen() {
      dispose()
      dispose = show()
    },
    external(value: string) {
      supplement = value
      revision++
    },
    conflict() {
      revision++
    },
    dispose() {
      dispose()
      setupDispose()
    },
  }
}
