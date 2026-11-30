import { For, Show } from "solid-js"
import type { CodeReviewIntegratedComparison } from "../../integrations/contract.ts"
import type { IntegrationTarget } from "../transport.ts"
import { planScopeSummary } from "./plan-scope.ts"
import type { PlanScopeAssociation } from "./plan-scope.ts"

export function TargetLine(props: { target: IntegrationTarget }) {
  return (
    <div class="lz-review-target" title="Where this task's work lands">
      <span class="lz-review-mono">{props.target.branch}</span>
      <Show when={props.target.pullRequest}>{(pull) => <span> · PR #{pull().number}</span>}</Show>
    </div>
  )
}

export function IntegratedTargetLine(props: { result: CodeReviewIntegratedComparison }) {
  const integration = () => props.result.integration
  const target = () => integration().target
  const pull = () => target()?.pullRequest
  return (
    <div class="lz-review-target" title="Actual integrated target comparison">
      <span>Actual integration</span>
      <Show when={target()?.branch}>
        {(branch) => <span class="lz-review-mono"> · {branch()}</span>}
      </Show>
      <Show when={pull()}>
        {(pullRequest) => (
          <>
            {" · "}
            <a href={pullRequest().url} target="_blank" rel="noreferrer">
              {pullRequest().number ? `PR #${pullRequest().number}` : "Open pull request"}
            </a>
          </>
        )}
      </Show>
      <span class="lz-review-mono">
        {" · target "}
        {integration().targetBeforeRevision?.slice(0, 7) ?? "—"} →{" "}
        {integration().targetAfterRevision?.slice(0, 7) ?? "—"}
      </span>
      <Show when={integration().batch}>
        {(batch) => (
          <span>
            {" · "}Shared batch with {batch().taskIDs.length} tasks; landed changes are not
            exclusive authorship.
          </span>
        )}
      </Show>
      <Show when={integration().attemptID}>
        {(attemptID) => (
          <span class="lz-review-mono" title="Source attempt">
            {" · source attempt "}
            {attemptID().slice(0, 8)}
          </span>
        )}
      </Show>
      <Show when={integration().sourceArtifactRevision}>
        {(revision) => (
          <span class="lz-review-mono" title="Source attempt artifact">
            {" · source artifact "}
            {revision().slice(0, 7)}
          </span>
        )}
      </Show>
      <Show when={integration().sourceBaseRevision}>
        {(revision) => (
          <span class="lz-review-mono" title="Source attempt base">
            {" · source base "}
            {revision().slice(0, 7)}
          </span>
        )}
      </Show>
      <Show when={integration().sourceWorkspaceID}>
        {(workspace) => (
          <span class="lz-review-mono" title="Source workspace">
            {" · workspace "}
            {workspace().slice(0, 12)}
          </span>
        )}
      </Show>
      <Show when={integration().lineage === "uncertain"}>
        <span> · lineage uncertain</span>
      </Show>
      <details>
        <summary>Integration provenance</summary>
        <div class="lz-review-mono">Integration {integration().id}</div>
        <Show when={target()}>
          {(value) => (
            <div>
              Target {value().branch} · {value().id}
            </div>
          )}
        </Show>
        <Show when={integration().targetBeforeRevision}>
          {(value) => <div>Target before {value()}</div>}
        </Show>
        <Show when={integration().targetAfterRevision}>
          {(value) => <div>Target after {value()}</div>}
        </Show>
        <Show when={integration().attemptID}>{(value) => <div>Source attempt {value()}</div>}</Show>
        <Show when={integration().sourceArtifactRevision}>
          {(value) => <div>Source artifact {value()}</div>}
        </Show>
        <Show when={integration().sourceBaseRevision}>
          {(value) => <div>Source base {value()}</div>}
        </Show>
        <Show when={integration().sourceWorkspaceID}>
          {(value) => <div>Source workspace {value()}</div>}
        </Show>
        <Show when={integration().batch}>
          {(batch) => (
            <div>
              Shared batch {batch().batchID}; landed changes are not exclusive authorship.
              <For each={batch().taskIDs}>{(id) => <div>Task {id}</div>}</For>
            </div>
          )}
        </Show>
      </details>
    </div>
  )
}

export function PlanTargetLine(props: {
  association?: PlanScopeAssociation
  loading: boolean
  error?: string
  refresh(): void
}) {
  const association = () => props.association
  return (
    <div
      class="lz-review-target lz-review-plan-target"
      aria-label="Plan and pull request scope"
      title="A pull request link is metadata, not a remote-head observation."
    >
      <span class="lz-review-plan-target-summary" role="status">
        {planScopeSummary(association(), props.loading, props.error)}
      </span>
      <button
        type="button"
        class="lz-review-link lz-review-plan-refresh"
        aria-label="Refresh local plan comparison"
        title="Refresh the selected plan-home and local target-branch observation without changing pinned source links."
        disabled={props.loading}
        onClick={props.refresh}
      >
        {props.loading ? "Refreshing…" : "Refresh"}
      </button>
      <Show when={association()?.status === "available" ? association() : undefined}>
        {(value) => {
          const current = value()
          if (current.status !== "available") return null
          const pullRequest = current.target.pullRequest
          return pullRequest ? (
            <a
              class="lz-review-link lz-review-plan-pull"
              href={pullRequest.url}
              target="_blank"
              rel="noreferrer"
              aria-label={
                pullRequest.number
                  ? `Open pull request ${pullRequest.number}`
                  : "Open associated pull request"
              }
              title={pullRequest.title ?? pullRequest.url}
            >
              {pullRequest.number ? `Open PR #${pullRequest.number}` : "Open PR"}
            </a>
          ) : null
        }}
      </Show>
    </div>
  )
}
