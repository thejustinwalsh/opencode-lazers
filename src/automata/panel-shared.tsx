import type { PanelProps, SetupContext, Ui as HostUi } from "@opencode/plugin/gui"
import { Match, Show, Switch, createEffect, createMemo, createSignal, on } from "solid-js"
import type { Accessor, JSX } from "solid-js"
import { unwrap } from "solid-js/store"
import { createStream, type GuiStream, type GuiStreamOptions } from "../streams/gui.ts"
import type { Columns } from "../streams/frame.ts"
import type { SourceRef } from "../streams/source.ts"
import { TaskRing } from "../tasks/state-glyph.tsx"
import type { StreamsTransport } from "../streams/gui.ts"
import type { automataStores } from "./panel-stores.ts"
import type { StateView } from "./view-model.ts"
import type { AutomataCaller } from "./contract.ts"

export type AutomataContext = SetupContext<{ stores: typeof automataStores }>
export type AutomataUi = Pick<AutomataContext, "ui" | "dialogs" | "desktop" | "system" | "servers">
export type PanelSession = PanelProps["session"]
/** One connected view: the project's service, the session that reads it, and its streams. */
export type Connection = {
  client: PanelSession["server"]["client"]
  session?: string
  server: string
  project: string
  ownerKey?: string
  transport: StreamsTransport
  active?(): boolean
  signal?(): AbortSignal
  invoke?<T>(run: AutomataInvocation<T>): Promise<T>
}

export function sameAutomataOwner(left?: Connection, right?: Connection) {
  return (
    left === right ||
    Boolean(
      left &&
      right &&
      left.client === right.client &&
      left.server === right.server &&
      left.project === right.project &&
      left.ownerKey === right.ownerKey,
    )
  )
}

type AutomataInvocation<T> = (
  client: Connection["client"],
  caller: AutomataCaller,
  options: { location: { directory: string }; signal?: AbortSignal },
) => Promise<T>

export function automataCommand<T>(connection: Connection, run: AutomataInvocation<T>) {
  if (connection.invoke) return connection.invoke(run)
  if (!connection.session) return Promise.reject(new Error("Select a registered Automata owner."))
  return run(
    connection.client,
    { sessionID: connection.session },
    {
      location: { directory: connection.project },
    },
  )
}

export function automataServer(ctx: AutomataUi, connection: Connection) {
  if (connection.active?.() === false) return undefined
  const server = ctx.servers.get(connection.server)
  return server &&
    unwrap(server.client) === unwrap(connection.client) &&
    typeof server.local === "boolean"
    ? server
    : undefined
}

/** Hide releases every lease; cached rows keep the inspectors and drafts mounted. */
export function automataStream<F, C extends Columns>(
  connection: Connection,
  source: SourceRef<F, C>,
  options: () => GuiStreamOptions<F>,
): GuiStream<C> {
  if (!connection.active) return createStream(connection.transport, source, options)
  const current = createMemo(
    on(connection.active, (active) =>
      active ? createStream(connection.transport, source, options) : undefined,
    ),
  )
  const items = createMemo<ReturnType<GuiStream<C>["items"]>>((previous) => {
    const stream = current()
    return stream?.loaded() ? stream.items() : (previous ?? [])
  }, [])
  return {
    items,
    before: () => current()?.before() ?? 0,
    after: () => current()?.after() ?? 0,
    revision: () => current()?.revision() ?? 0,
    error: () => current()?.error(),
    loaded: () => current()?.loaded() ?? false,
    fresh: () => current()?.fresh() ?? false,
    slide: (delta) => current()?.slide(delta),
    seek: (anchor) => current()?.seek(anchor),
  }
}

export function StateGlyph(props: { ui: HostUi; view: StateView }): JSX.Element {
  const Ui = props.ui
  return (
    <span class="lz-automata-glyph" data-tone={props.view.tone} aria-hidden="true">
      <Switch fallback={<TaskRing glyph={props.view.glyph as never} />}>
        <Match when={props.view.glyph === "warning"}>
          <Ui.Icon name="warning" size="small" />
        </Match>
        <Match when={props.view.glyph === "failed"}>
          <Ui.Icon name="circle-x" size="small" />
        </Match>
      </Switch>
    </span>
  )
}

/** A labelled field; `issue` is the one thing wrong with it. */
export function Field(props: {
  label: string
  issue?: string | undefined
  children: JSX.Element
}): JSX.Element {
  return (
    <div class="lz-automata-field" data-invalid={props.issue ? "true" : undefined}>
      <span class="lz-automata-field-label">{props.label}</span>
      <div class="lz-automata-field-control">
        {props.children}
        <Show when={props.issue}>
          <span class="lz-automata-issue" role="alert">
            {props.issue}
          </span>
        </Show>
      </div>
    </div>
  )
}

/** Rows added to a window that has more to show. */
const GROW = 100

/** A window that grows until it holds every row of a short list, a page at a time. */
export function createGrowingWindow(): {
  window: Accessor<number>
  follow(stream: Pick<GuiStream<Columns>, "loaded" | "after">): void
} {
  const [window, setWindow] = createSignal(GROW)
  return {
    window,
    follow: (stream) =>
      createEffect(() => {
        if (stream.loaded() && stream.after() !== 0) setWindow((size) => size + GROW)
      }),
  }
}

/**
 * A stream's rows as stable keys and a lookup. Each frame brings new row objects; rendering by key
 * keeps an open row, its focus and its own streams through a live update.
 */
export function createKeyedRows<R extends object>(
  items: Accessor<readonly R[]>,
  key: (row: R) => string,
): { keys: Accessor<string[]>; row(key: string): R } {
  const byKey = createMemo(() => new Map(items().map((row) => [key(row), row])))
  const keys = createMemo(() => [...byKey().keys()])
  // A row that just left is read once more while its element is removed.
  return { keys, row: (id) => byKey().get(id) ?? ({} as R) }
}
