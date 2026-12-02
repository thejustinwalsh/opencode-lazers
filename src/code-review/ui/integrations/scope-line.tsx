import type { JSX } from "solid-js"
import { Show } from "solid-js"
import type { CodeReviewComparison } from "../../contract.ts"

/** The comparison identity, rather than the requested selector, owns the displayed range. */
export function ScopeLine(props: {
  comparison?: CodeReviewComparison
  landed: boolean
  children?: JSX.Element
}) {
  const identity = () => props.comparison?.identity
  return (
    <Show when={props.comparison?.available && identity()}>
      {(value) => (
        <details class="lz-review-target lz-review-scope" aria-label="Pinned comparison scope">
          <summary aria-label="Comparison details">
            <span class="lz-review-mono">
              <Show
                when={value().baseRevision && value().headRevision}
                fallback="Comparison details"
              >
                {value().baseRevision?.slice(0, 7)} → {value().headRevision?.slice(0, 7)}
              </Show>
            </span>
          </summary>
          <div class="lz-review-scope-details">
            <div>{props.landed ? `Landed target · ${value().mode}` : `${value().mode} source`}</div>
            <Show when={value().baseRevision}>{(base) => <div>Base {base()}</div>}</Show>
            <Show when={value().headRevision}>{(head) => <div>Head {head()}</div>}</Show>
            <Show when={value().attemptID}>{(attempt) => <div>Attempt {attempt()}</div>}</Show>
            <div>Comparison {value().comparisonID}</div>
            {props.children}
          </div>
        </details>
      )}
    </Show>
  )
}
