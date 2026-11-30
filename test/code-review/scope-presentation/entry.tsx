import { createSignal, Show } from "solid-js"
import { render } from "solid-js/web"
import type { CodeReviewComparison } from "../../../src/code-review/contract.ts"
import type {
  CodeReviewIntegration,
  CodeReviewIntegrationTarget,
} from "../../../src/code-review/integrations/contract.ts"
import { ScopeLine } from "../../../src/code-review/ui/integrations/scope-line.tsx"
import {
  IntegratedTargetLine,
  PlanTargetLine,
} from "../../../src/code-review/ui/integrations/presentation.tsx"
import { IntegrationWindowSelect } from "../../../src/code-review/ui/integrations/window-select.tsx"
import { integrationOptions } from "../../../src/code-review/ui/integrations/label.ts"
import { planScopeComparison } from "../../../src/code-review/ui/integrations/scope-selection.ts"
import {
  resolvePlanScopeAssociation,
  type PlanScopeAssociation,
} from "../../../src/code-review/ui/integrations/plan-scope.ts"
import type { ReviewIntegrationsTransport } from "../../../src/code-review/ui/integrations/transport.ts"

export function mount(
  root: HTMLElement,
  comparison: CodeReviewComparison,
  entries: CodeReviewIntegration[],
) {
  const [selected, setSelected] = createSignal("")
  const [windowEntries, setWindowEntries] = createSignal(entries)
  const [source, setSource] = createSignal(comparison)
  const [association, setAssociation] = createSignal<PlanScopeAssociation>()
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const selectedIntegration = () => entries.find((entry) => entry.id === selected())
  const currentComparison = () => {
    const entry = selectedIntegration()
    return entry
      ? {
          ...source(),
          identity: {
            ...source().identity,
            baseRevision: entry.targetBeforeRevision,
            headRevision: entry.targetAfterRevision,
          },
        }
      : source()
  }
  let slides = 0
  const dispose = render(
    () => (
      <div class="lz-review">
        <header class="lz-review-header">
          <div class="lz-review-controls">
            <IntegrationWindowSelect
              label="Actual integration"
              options={integrationOptions(windowEntries(), selected())}
              value={selected()}
              change={setSelected}
              slide={(n) => {
                slides += n
                setWindowEntries(n > 0 ? entries.slice(0, 1) : entries)
              }}
            />
          </div>
          <ScopeLine comparison={currentComparison()} landed={Boolean(selectedIntegration())} />
          <Show when={selectedIntegration()}>
            {(entry) => (
              <IntegratedTargetLine
                result={{ comparison: currentComparison(), integration: entry() }}
              />
            )}
          </Show>
          <PlanTargetLine
            association={association()}
            loading={loading()}
            error={error()}
            refresh={() => {}}
          />
        </header>
      </div>
    ),
    root,
  )
  return {
    dispose,
    selected,
    slides: () => slides,
    setSource,
    setWindowEntries,
    async resolve(input: {
      taskID?: string
      planID?: string
      outdated?: boolean
      loading?: boolean
      target?: CodeReviewIntegrationTarget | null
      error?: string
    }) {
      setAssociation(undefined)
      setError(undefined)
      setLoading(Boolean(input.loading))
      const valid = planScopeComparison({
        resolved: comparison,
        projectID: "project",
        taskID: input.taskID ?? "task",
        request: { mode: "plan", taskID: input.taskID ?? "task", planID: input.planID ?? "plan" },
        revisions: [],
        baselines: [],
        loading: Boolean(input.loading),
        outdated: Boolean(input.outdated),
      })
      if (!valid) return
      if (input.error) {
        setError(input.error)
        return
      }
      const transport = {
        planTarget: async () => input.target ?? null,
      } as unknown as ReviewIntegrationsTransport
      setAssociation(
        await resolvePlanScopeAssociation({
          comparison: valid,
          projectID: "project",
          integrations: transport,
          signal: new AbortController().signal,
        }),
      )
    },
  }
}
