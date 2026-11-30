import { createComponent, createRoot, createSignal } from "solid-js"
import type { JSX } from "solid-js"
import { render } from "solid-js/web"
import { PluginContext } from "../../node_modules/@opencode/plugin/dist/gui/internal.js"
import { setupCapacity } from "../../src/settings/capacity.tsx"
import { frameSize, writeFrame, type Columns } from "../../src/streams/frame.ts"
import {
  projectCapacityColumns,
  projectGlobalColumns,
} from "../../src/streams/sources/projects-ref.ts"

export function mountCapacity(root: HTMLElement, options?: { deferred?: boolean }) {
  const writes: { method: string; input: unknown }[] = []
  let finish: ((value: { ok: boolean }) => void) | undefined
  const streams = new Map<string, string>()
  let seq = 0
  const rows = [
    {
      scope_id: "global",
      scope_kind: "global",
      configured_limit: 8,
      configured_source: "stored",
      active: 3,
      queued: 2,
      effective_limit: 8,
      over_limit: true,
    },
    {
      scope_id: "project",
      scope_kind: "project",
      project_key: "p",
      configured_limit: 3,
      configured_source: "stored",
      active: 2,
      queued: 1,
      effective_limit: 3,
      over_limit: false,
    },
    {
      scope_id: "root",
      scope_kind: "root",
      project_key: "p",
      root_key: "/repo",
      configured_limit: 2,
      configured_source: "root-override",
      active: 2,
      queued: 1,
      effective_limit: 2,
      over_limit: false,
    },
    {
      scope_id: "inherited",
      scope_kind: "root",
      project_key: "p",
      root_key: "/other",
      configured_limit: 5,
      configured_source: "root-default",
      inherited_from: "global.rootSlots",
      active: 0,
      queued: 0,
      effective_limit: 3,
      over_limit: false,
    },
  ]
  const frame = (source: string) => {
    const columns: Columns =
      source === "projects.global" ? projectGlobalColumns : projectCapacityColumns
    const records: Record<string, unknown>[] =
      source === "projects.global" ? [{ id: 1, settings: { rootSlots: 5 } }] : rows
    const cells = records.map((row) => Object.keys(columns).map((key) => row[key] ?? null))
    const bytes = new Uint8Array(frameSize(columns, cells))
    writeFrame(
      bytes.buffer,
      0,
      columns,
      { revision: ++seq, count: cells.length, before: 0, after: 0 },
      cells,
    )
    return { seq, data: btoa(String.fromCharCode(...bytes)) }
  }
  const methods = {
    setupStatus: async () => ({
      ok: true,
      key: "p",
      code: "PRJ",
      state: "active",
      dismissed: false,
    }),
    open: async (input: { stream: string; source: string }) => {
      streams.set(input.stream, input.source)
      return frame(input.source)
    },
    read: async (input: { stream: string }) => frame(streams.get(input.stream)!),
    close: async () => ({}),
    touch: async () => ({ alive: true }),
    setCapacitySetting: async (input: unknown) => {
      writes.push({ method: "setCapacitySetting", input })
      if (options?.deferred)
        return await new Promise<{ ok: boolean }>((resolve) => {
          finish = resolve
        })
      return { ok: true }
    },
    setRootCapacity: async (input: unknown) => {
      writes.push({ method: "setRootCapacity", input })
      return { ok: true }
    },
    clearRootCapacity: async (input: unknown) => {
      writes.push({ method: "clearRootCapacity", input })
      return { ok: true }
    },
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
  const client = { rpc: () => methods }
  const session = { id: "s", server: { id: "server", client }, location: { directory: "/repo" } }
  const alternate = { ...session, id: "s2", location: { directory: "/repo.worktrees/other" } }
  const [current, setCurrent] = createSignal(session)
  const ctx = {
    signal: new AbortController().signal,
    sessions: { current },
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
      TextInput: (props: { label: string; value: string; onInput(value: string): void }) => (
        <input
          aria-label={props.label}
          value={props.value}
          onInput={(event) => props.onInput(event.currentTarget.value)}
        />
      ),
      Button: (props: { children: JSX.Element; onClick(): void }) => (
        <button onClick={props.onClick}>{props.children}</button>
      ),
    },
  }
  let Section!: ReturnType<typeof setupCapacity>
  const setupDispose = createRoot((dispose) => {
    createComponent(PluginContext.Provider, {
      value: ctx as never,
      get children() {
        Section = setupCapacity(ctx as never)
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
    switchCheckout(other: boolean) {
      setCurrent(other ? alternate : session)
    },
    finish(ok: boolean) {
      finish?.({ ok })
    },
    dispose() {
      dispose()
      setupDispose()
    },
  }
}
