import { createComponent, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { PluginContext } from "../../node_modules/@opencode/plugin/dist/gui/internal.js"
import { SelectedProject } from "../../src/settings/selected-project.tsx"
import { setupSettingsSelection } from "../../src/settings/selection.tsx"
import { projectSetupColumns } from "../../src/streams/sources/projects-ref.ts"
import { frameSize, writeFrame } from "../../src/streams/frame.ts"

export function mountProjectPicker(root: HTMLElement) {
  const sessions = ["local", 'remote"server'].map((id) => ({
    key: `${id}\nses_shared`,
    server: { id },
  }))
  const ctx = {
    sessions: { list: () => sessions, current: () => undefined },
    ui: {
      SettingsSection: (props: { children: JSX.Element }) => <section>{props.children}</section>,
      SettingsRow: (props: { children: JSX.Element }) => <div>{props.children}</div>,
      Select: (props: {
        options: { value: string; label: string }[]
        onChange(value: string): void
      }) => (
        <select onChange={(event) => props.onChange(event.currentTarget.value)}>
          {props.options.map((option) => (
            <option value={option.value}>{option.label}</option>
          ))}
        </select>
      ),
    },
  }
  let picker!: ReturnType<typeof setupSettingsSelection>
  const dispose = render(
    () =>
      createComponent(PluginContext.Provider, {
        value: ctx as never,
        get children() {
          picker = setupSettingsSelection(ctx as never)
          return <picker.Selector />
        },
      }),
    root,
  )
  return { dispose, selected: () => picker.session()?.key }
}

export function mountSelectedProject(root: HTMLElement, summary: Record<string, unknown>) {
  let seq = 0
  const frame = () => {
    const cells = [Object.keys(projectSetupColumns).map((key) => summary[key] ?? null)]
    const bytes = new Uint8Array(frameSize(projectSetupColumns, cells))
    writeFrame(
      bytes.buffer,
      0,
      projectSetupColumns,
      { revision: ++seq, count: 1, before: 0, after: 0 },
      cells,
    )
    return { seq, data: btoa(String.fromCharCode(...bytes)) }
  }
  const rpc = {
    setupStatus: async () => ({ ok: true, key: "project-key", code: "PRJ" }),
    open: async () => frame(),
    read: async () => frame(),
    close: async () => ({}),
    touch: async () => ({ alive: true }),
    events: {
      subscribe: (_name: string, options: { signal: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          await new Promise<void>((resolve) =>
            options.signal.addEventListener("abort", () => resolve(), { once: true }),
          )
        },
      }),
    },
  }
  const client = {
    rpc: () => rpc,
    project: { list: async () => [{ id: "p", canonical: "/canonical" }] },
  }
  const session = {
    id: "s",
    server: { id: "server", client },
    location: { directory: "/canonical.worktrees/worker" },
  }
  const ctx = { signal: new AbortController().signal }
  return render(() => <SelectedProject ctx={ctx as never} session={session as never} />, root)
}
