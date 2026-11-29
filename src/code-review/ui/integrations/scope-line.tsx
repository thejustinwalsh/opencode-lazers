import { Show } from "solid-js"
import type { CodeReviewComparison } from "../../contract.ts"

/** The comparison identity, rather than the requested selector, owns the displayed range. */
export function ScopeLine(props: { comparison?: CodeReviewComparison; landed: boolean }) {
  const identity = () => props.comparison?.identity
  return (
    <Show when={props.comparison?.available && identity()}>
      {(value) => (
        <div class="lz-review-target lz-review-scope" aria-label="Pinned comparison scope">
          <span>{props.landed ? `Landed target · ${value().mode}` : `${value().mode} source`}</span>
          <Show when={value().baseRevision}>
            {(base) => <span class="lz-review-mono"> · {base().slice(0, 7)}</span>}
          </Show>
          <Show when={value().headRevision}>
            {(head) => <span class="lz-review-mono"> → {head().slice(0, 7)}</span>}
          </Show>
          <details>
            <summary>Comparison identity</summary>
            <div>Mode {value().mode}</div>
            <Show when={value().baseRevision}>{(base) => <div>Base {base()}</div>}</Show>
            <Show when={value().headRevision}>{(head) => <div>Head {head()}</div>}</Show>
            <Show when={value().attemptID}>{(attempt) => <div>Attempt {attempt()}</div>}</Show>
            <div>Comparison {value().comparisonID}</div>
          </details>
        </div>
      )}
    </Show>
  )
}
