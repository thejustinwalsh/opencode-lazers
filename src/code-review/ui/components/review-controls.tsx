import type { SetupContext } from "@opencode/plugin/gui"
import { Show } from "solid-js"
import type { CodeReviewMode } from "../../contract.ts"
import type { AttemptChoice, SinceChoice } from "../model/since-options.ts"
import type { ReviewRequest } from "../model/anchor.ts"
import { reviewStores } from "../state.ts"

type ReviewUI = SetupContext<{ stores: typeof reviewStores }>["ui"]

export function ReviewControls(props: {
  ui: ReviewUI
  mode: CodeReviewMode
  request: ReviewRequest
  modeOptions: Array<{ value: CodeReviewMode; label: string }>
  attemptOptions: AttemptChoice[]
  sinceBaseOptions: SinceChoice[]
  sinceHeadOptions: AttemptChoice[]
  sinceHeadNotice?: string
  sinceHeadValue: string
  integrationOptions: AttemptChoice[]
  integrationID?: string
  integrationsHaveMore: boolean
  integrationsMoreLoading: boolean
  currentSinceBaseValue: string
  latestAttemptID?: string | null
  historyHasMore: boolean
  historyMoreLoading: boolean
  baselinesHasMore: boolean
  baselineMoreLoading: boolean
  comparisonAvailable: boolean
  outdated: boolean
  markingReviewed: boolean
  setRequest(request: ReviewRequest): void
  chooseSinceBase(value: string): void
  chooseSinceHead(value: string): void
  chooseIntegration(value: string): void
  loadMoreIntegrations(): void
  loadMoreAttempts(): void
  loadMoreBaselines(): void
  markReviewed(): void
}) {
  const Ui = props.ui
  return (
    <>
      <Ui.Select
        label="Comparison"
        options={props.modeOptions}
        value={props.mode}
        onChange={(mode) => props.setRequest({ ...props.request, mode })}
      />
      <Show when={props.mode === "attempt"}>
        <Ui.Select
          label="Attempt"
          options={props.attemptOptions}
          value={props.request.attemptID ?? props.latestAttemptID ?? ""}
          onChange={(attemptID) => props.setRequest({ mode: "attempt", attemptID })}
        />
      </Show>
      <Show when={props.mode === "since"}>
        <Ui.Select
          label="Baseline"
          options={props.sinceBaseOptions}
          value={props.currentSinceBaseValue}
          onChange={props.chooseSinceBase}
        />
        <span style={{ color: "var(--text-weak)" }} aria-hidden="true">
          →
        </span>
        <Ui.Select
          label="Newer revision"
          options={props.sinceHeadOptions}
          value={props.sinceHeadValue}
          onChange={props.chooseSinceHead}
        />
        <Show when={props.sinceHeadNotice}>
          {(notice) => (
            <span role="status" class="lz-review-since-notice">
              {notice()}
            </span>
          )}
        </Show>
      </Show>
      <Show when={props.integrationOptions.length > 0}>
        <>
          <Ui.Select
            label="Actual integration"
            options={props.integrationOptions}
            value={props.integrationID ?? ""}
            onChange={props.chooseIntegration}
          />
          <Show when={props.integrationsHaveMore}>
            <Ui.Button
              size="small"
              variant="ghost"
              disabled={props.integrationsMoreLoading}
              onClick={props.loadMoreIntegrations}
            >
              {props.integrationsMoreLoading ? "Loading integrations…" : "More integrations"}
            </Ui.Button>
          </Show>
        </>
      </Show>
      <Show when={isAttemptHistoryMode(props.mode) && props.historyHasMore}>
        <Ui.Button
          size="small"
          variant="ghost"
          disabled={props.historyMoreLoading}
          onClick={props.loadMoreAttempts}
        >
          {props.historyMoreLoading ? "Loading attempts…" : "More attempts"}
        </Ui.Button>
      </Show>
      <Show when={props.mode === "since" && props.baselinesHasMore}>
        <Ui.Button
          size="small"
          variant="ghost"
          disabled={props.baselineMoreLoading}
          onClick={props.loadMoreBaselines}
        >
          {props.baselineMoreLoading ? "Loading reviews…" : "Older reviews"}
        </Ui.Button>
      </Show>
      <Show when={props.comparisonAvailable && !props.outdated}>
        <Ui.Button
          size="small"
          variant="ghost"
          disabled={props.markingReviewed}
          onClick={props.markReviewed}
        >
          {props.markingReviewed ? "Marking reviewed…" : "Mark reviewed"}
        </Ui.Button>
      </Show>
    </>
  )
}

function isAttemptHistoryMode(mode: CodeReviewMode) {
  return mode === "since" || mode === "attempt"
}
