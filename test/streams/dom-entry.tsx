import { createSignal, For } from "solid-js"
import { render } from "solid-js/web"
import {
  createStream,
  type GuiStreamOptions,
  type GuiStream,
  type StreamsTransport,
} from "../../src/streams/gui.ts"
import { sourceRef } from "../../src/streams/source.ts"
import { itemColumns } from "../../src/streams/test-source.ts"
import { IntegrationWindowSelect } from "../../src/code-review/ui/integrations/window-select.tsx"

const source = sourceRef({ name: "test.items", columns: itemColumns })

export function integrationPickerHarness(root: HTMLElement, transport: StreamsTransport) {
  let current!: GuiStream<typeof itemColumns>
  const dispose = render(() => {
    const stream = createStream(transport, source, () => ({ filter: {}, order: "id", window: 5 }))
    const [selected, setSelected] = createSignal("")
    current = stream
    return (
      <IntegrationWindowSelect
        label="Newer revision"
        value={selected()}
        options={stream.items().map((row) => ({ value: String(row.id), label: String(row.title) }))}
        change={setSelected}
        slide={(direction) => {
          if ((direction > 0 ? stream.after() : stream.before()) && stream.loaded())
            stream.slide(direction * 4)
        }}
      />
    )
  }, root)
  return { dispose, stream: () => current }
}

/** A list showing 50 rows of a stream whose window is wider, plus one scroll control. */
export function harness(
  root: HTMLElement,
  transport: StreamsTransport,
  initial: GuiStreamOptions<object>,
  visible = 50,
) {
  const [options, setOptions] = createSignal(initial)
  let current!: GuiStream<typeof itemColumns>
  const dispose = render(() => {
    const stream = createStream(transport, source, options)
    current = stream
    return (
      <div>
        <span aria-label="range">
          {stream.before()}/{stream.items().length}/{stream.after()}
        </span>
        <ul>
          <For each={stream.items().slice(0, visible)}>{(row) => <li>{String(row.title)}</li>}</For>
        </ul>
        <button onClick={() => stream.slide(25)}>scroll</button>
      </div>
    )
  }, root)
  return { dispose, setOptions, stream: () => current }
}
