import type { Plugin } from "@opencode/plugin/gui"
import { For, Show, createSignal, onCleanup } from "solid-js"
import { Streams } from "../../streams/contract.ts"
import { createStream, rpcStreamsTransport, type GuiStream } from "../../streams/gui.ts"
import type { Columns } from "../../streams/frame.ts"
import type { SourceRef } from "../../streams/source.ts"
import { gambitHistoryRefs, type GambitHistoryFilter } from "./stream-ref.ts"

type Context = Parameters<Plugin.Setup>[0]
type Session = NonNullable<ReturnType<Context["sessions"]["current"]>>
type HistoryProps = { context: Context; session: Session }

export function GambitHistory(props: HistoryProps) {
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())
  const transport = rpcStreamsTransport(
    () => props.session.server.client.rpc(Streams),
    AbortSignal.any([props.context.signal, lifetime.signal]),
    {
      ...(props.session.location
        ? { location: { directory: props.session.location.directory } }
        : {}),
      ready: async () => props.context.sessions.current() === props.session,
    },
  )
  const deliveries = createStream(transport, gambitHistoryRefs.deliveries, () => ({
    filter: { sessionID: props.session.id },
    order: "newest",
    window: 10,
  }))
  const [selected, setSelected] = createSignal("")
  return (
    <>
      <WindowControls stream={deliveries} pageSize={10} />
      <For each={deliveries.items()}>
        {(row) => (
          <details
            onToggle={(event) => {
              if (event.currentTarget.open) setSelected(String(row.id))
            }}
          >
            <summary>
              {String(row.task_id ?? "")} · {String(row.task_state ?? "")} ·{" "}
              {String(row.attempt_state ?? "")}
            </summary>
            <pre>{JSON.stringify(row.receipt, null, 2)}</pre>
            <Show when={selected() === row.id}>
              <HistoryWindow
                transport={transport}
                sessionID={props.session.id}
                source={gambitHistoryRefs.deliveries}
                deliveryID={String(row.id)}
                order="newest"
                pageSize={1}
                label="Original guidance and sources"
              />
              <HistoryWindow
                transport={transport}
                sessionID={props.session.id}
                source={gambitHistoryRefs.checks}
                deliveryID={String(row.id)}
                order="oldest"
                pageSize={20}
                label="Subsequent check results (not causal attribution)"
              />
            </Show>
          </details>
        )}
      </For>
      <details>
        <summary>Lookup overhead (includes no-match and reread work)</summary>
        <HistoryWindow
          transport={transport}
          sessionID={props.session.id}
          source={gambitHistoryRefs.lookups}
          order="newest"
          pageSize={20}
          label="Lookup measurements"
        />
      </details>
    </>
  )
}

function WindowControls<C extends Columns>(props: { stream: GuiStream<C>; pageSize: number }) {
  return (
    <div>
      <button
        type="button"
        disabled={!props.stream.before()}
        onClick={() => props.stream.slide(-props.pageSize)}
      >
        Previous
      </button>
      <button
        type="button"
        disabled={!props.stream.after()}
        onClick={() => props.stream.slide(props.pageSize)}
      >
        Next
      </button>
      <Show when={props.stream.error()}>{(error) => <p role="alert">{error().message}</p>}</Show>
    </div>
  )
}

function HistoryWindow<C extends Columns>(props: {
  transport: Parameters<typeof createStream>[0]
  sessionID: string
  source: SourceRef<GambitHistoryFilter, C>
  deliveryID?: string
  order: string
  pageSize: number
  label: string
}) {
  const stream = createStream(props.transport, props.source, () => ({
    filter: {
      sessionID: props.sessionID,
      ...(props.deliveryID ? { deliveryID: props.deliveryID } : {}),
    },
    order: props.order,
    window: props.pageSize,
  }))
  return (
    <details>
      <summary>{props.label}</summary>
      <WindowControls stream={stream} pageSize={props.pageSize} />
      <For each={stream.items()}>{(row) => <pre>{JSON.stringify(row, null, 2)}</pre>}</For>
    </details>
  )
}
