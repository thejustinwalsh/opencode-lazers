import type { PanelProps, SetupContext, Ui as HostUi } from "@opencode/plugin/gui"
import { Match, Show, Switch, createEffect, createMemo, createSignal } from "solid-js"
import type { Accessor, JSX } from "solid-js"
import type { GuiStream } from "../streams/gui.ts"
import type { Columns } from "../streams/frame.ts"
import { TaskRing } from "../tasks/state-glyph.tsx"
import type { StreamsTransport } from "../streams/gui.ts"
import type { automataStores } from "./panel-stores.ts"
import type { StateView } from "./view-model.ts"

export type AutomataContext = SetupContext<{ stores: typeof automataStores }>
export type PanelSession = PanelProps["session"]
/** One connected view: the project's service, the session that reads it, and its streams. */
export type Connection = {
  client: PanelSession["server"]["client"]
  session: string
  server: string
  project: string
  transport: StreamsTransport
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
