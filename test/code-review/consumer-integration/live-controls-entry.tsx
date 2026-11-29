import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { ReviewControls } from "../../../src/code-review/ui/components/review-controls.tsx"
import { createIntegrationCatalog } from "../../../src/code-review/ui/integrations/catalog.ts"
import { createSinceHeadSelection } from "../../../src/code-review/ui/integrations/since-head-selection.ts"
import type { CodeReviewReviewedBaseline } from "../../../src/code-review/contract.ts"
import type { ReviewRequest } from "../../../src/code-review/ui/model/anchor.ts"
import { rpcReviewTransport } from "../../../src/code-review/ui/transport.ts"

type Client = Parameters<typeof rpcReviewTransport>[0]["client"]

/** The Changes landing controls as the panel composes them, over a registered client. */
export function mountControls(
  root: HTMLElement,
  initial: {
    taskID: string
    projectDirectory: string
    request: ReviewRequest
    baselines: CodeReviewReviewedBaseline[]
  },
) {
  const connect = (client: Client, signal: AbortSignal) =>
    rpcReviewTransport({
      client,
      sessionID: "ses_review",
      projectID: "project",
      projectDirectory: initial.projectDirectory,
      signal,
    })
  const [taskID, setTaskID] = createSignal<string | undefined>(initial.taskID)
  const [transport, setTransport] = createSignal<ReturnType<typeof connect>>()
  const [request, setRequest] = createSignal<ReviewRequest>(initial.request)
  const [baselines, setBaselines] = createSignal(initial.baselines)
  const [integrationID, setIntegrationID] = createSignal("")
  let notice: () => string | undefined = () => undefined
  let error: () => Error | undefined = () => undefined
  const dispose = render(() => {
    const catalog = createIntegrationCatalog({
      taskID,
      transport: () => transport()?.integrations,
    })
    const head = createSinceHeadSelection({
      taskID,
      contextKey: () => `${taskID()}`,
      mode: () => request().mode,
      request,
      baselines,
      revisions: () => [],
      attempts: () => [],
      integrations: catalog.entries,
      locate: catalog.locate,
      transport,
      refresh: () => 0,
      apply: setRequest,
    })
    notice = head.notice
    error = catalog.error
    const Ui = {
      Select: (props: { label: string }) => <i>{props.label}</i>,
      Button: () => <i />,
    }
    return (
      <ReviewControls
        ui={Ui as never}
        mode={request().mode}
        request={request()}
        modeOptions={[]}
        attemptOptions={[]}
        sinceBaseOptions={[]}
        sinceHeadOptions={head.options()}
        sinceHeadNotice={head.notice()}
        sinceHeadValue={head.selectedValue()}
        integrationOptions={catalog
          .entries()
          .map((entry) => ({ value: entry.id, label: entry.id }))}
        integrationID={integrationID()}
        slideIntegrations={catalog.slide}
        currentSinceBaseValue=""
        historyHasMore={false}
        historyMoreLoading={false}
        baselinesHasMore={false}
        baselineMoreLoading={false}
        comparisonAvailable={false}
        outdated={false}
        markingReviewed={false}
        setRequest={setRequest}
        chooseSinceBase={() => {}}
        chooseSinceHead={head.choose}
        chooseIntegration={setIntegrationID}
        loadMoreAttempts={() => {}}
        loadMoreBaselines={() => {}}
        markReviewed={() => {}}
      />
    )
  }, root)
  return {
    dispose,
    setTaskID,
    setRequest,
    setBaselines,
    connect: (client: Client, signal: AbortSignal) => setTransport(() => connect(client, signal)),
    request,
    integrationID,
    notice: () => notice(),
    error: () => error(),
  }
}
