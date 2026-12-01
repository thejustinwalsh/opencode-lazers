import { createEffect, createSignal, For, onCleanup, Show } from "solid-js"
import type { FindingLocation, ReviewFinding, ReviewFindingsPage } from "../../findings/contract.ts"
import type { ReviewSession } from "../session.ts"
import type { ReviewTransport } from "../transport.ts"

export function createFindings(
  session: () => ReviewSession | undefined,
  transport: () => ReviewTransport | undefined,
) {
  const [open, setOpen] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const [page, setPage] = createSignal<ReviewFindingsPage>()
  const [selected, setSelected] = createSignal<ReviewFinding>()
  const [rows, setRows] = createSignal<readonly ReviewFinding[]>([])
  let active: AbortController | undefined
  let loadedFor: ReviewSession | undefined
  async function load(cursor?: string) {
    const current = session()
    const read = transport()?.findings
    if (!current || !read || current.signal.aborted) return
    active?.abort()
    const controller = new AbortController()
    active = controller
    const signal = AbortSignal.any([current.signal, controller.signal])
    const comparisonID = current.comparison.identity.comparisonID
    if (!cursor) {
      setRows([])
      setPage(undefined)
      setSelected(undefined)
      current.setFindings([])
    }
    setFailed(false)
    setBusy(true)
    try {
      const result = await read({ comparisonID, ...(cursor ? { cursor } : {}) }, signal)
      if (signal.aborted || session() !== current || result.comparisonID !== comparisonID) return
      const next = cursor ? [...rows(), ...result.findings] : result.findings
      current.setFindings(next)
      loadedFor = current
      setRows(next)
      setPage(result)
    } catch {
      if (!signal.aborted && session() === current) setFailed(true)
    } finally {
      if (active === controller) {
        active = undefined
        setBusy(false)
      }
    }
  }
  createEffect(() => {
    const current = session()
    if (!open() || !current || !transport()?.findings) return
    // Session/transport replacement and closing the disclosure cancel in-flight work.
    if (loadedFor !== current) void load()
    onCleanup(() => {
      active?.abort()
      active = undefined
      setBusy(false)
    })
  })
  return {
    open,
    setOpen,
    busy,
    failed,
    page,
    rows,
    selected,
    load,
    select(finding: ReviewFinding) {
      if (finding.location.source.comparisonID !== session()?.comparison.identity.comparisonID)
        return
      setOpen(true)
      setSelected(finding)
    },
  }
}

function LocationButton(props: { pin: FindingLocation; jump(pin: FindingLocation): void }) {
  return (
    <button class="lz-review-link" type="button" onClick={() => props.jump(props.pin)}>
      {props.pin.source.side} · {props.pin.source.path}
      {props.pin.range ? `:${props.pin.range.startLine}` : ""}
    </button>
  )
}

function FindingDetail(props: { finding: ReviewFinding; jump(pin: FindingLocation): void }) {
  return (
    <>
      <p>{props.finding.summary}</p>
      <p>
        {props.finding.provider} {props.finding.version} · {props.finding.rule} ·{" "}
        {props.finding.severity} · {props.finding.provenance}
      </p>
      <LocationButton pin={props.finding.location} jump={props.jump} />
      <For each={props.finding.related}>
        {(pin) => <LocationButton pin={pin} jump={props.jump} />}
      </For>
    </>
  )
}

export function FindingsPanel(props: {
  findings: ReturnType<typeof createFindings>
  jump(pin: FindingLocation): void
}) {
  const state = props.findings
  return (
    <div class="lz-review-findings">
      <button
        type="button"
        class="lz-review-link"
        aria-expanded={state.open()}
        onClick={() => state.setOpen(!state.open())}
      >
        Findings
      </button>
      <Show when={state.open()}>
        <section
          aria-label="Advisory review findings"
          style={{ "max-height": "18rem", overflow: "auto" }}
        >
          <Show when={state.busy()}>
            <p role="status">Analyzing pinned comparison…</p>
          </Show>
          <Show when={state.failed()}>
            <p role="status">Findings could not be read.</p>
            <button type="button" onClick={() => void state.load()}>
              Retry
            </button>
          </Show>
          <ul>
            <For each={state.page()?.providers}>
              {(provider) => (
                <li>
                  {provider.provider} · {provider.state}
                  {provider.reason ? ` (${provider.reason})` : ""}
                </li>
              )}
            </For>
          </ul>
          <Show
            when={
              state.page()?.providers.some((provider) => provider.state === "pending") &&
              !state.busy()
            }
          >
            <button type="button" onClick={() => void state.load()}>
              Check again
            </button>
          </Show>
          <Show
            when={
              state.page() &&
              !state.rows().length &&
              !state.busy() &&
              state
                .page()!
                .providers.some(
                  (provider) => provider.state === "complete" || provider.state === "partial",
                )
            }
          >
            <p>No findings in the completed coverage shown above.</p>
          </Show>
          <Show when={state.selected()} keyed>
            {(finding) => (
              <section aria-label="Selected finding">
                <FindingDetail finding={finding} jump={props.jump} />
              </section>
            )}
          </Show>
          <ol>
            <For each={state.rows()}>
              {(finding) => (
                <li>
                  <details>
                    <summary>
                      {finding.provider} · {finding.summary} · {finding.location.source.path}
                    </summary>
                    <FindingDetail finding={finding} jump={props.jump} />
                  </details>
                </li>
              )}
            </For>
          </ol>
          <Show when={state.page()?.nextCursor} keyed>
            {(cursor) => (
              <button type="button" disabled={state.busy()} onClick={() => void state.load(cursor)}>
                More findings
              </button>
            )}
          </Show>
        </section>
      </Show>
    </div>
  )
}
