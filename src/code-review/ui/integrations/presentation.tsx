import { Show } from "solid-js"
import type { CodeReviewIntegratedComparison } from "../../integrations/contract.ts"
import type { IntegrationTarget } from "../transport.ts"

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
    </div>
  )
}
