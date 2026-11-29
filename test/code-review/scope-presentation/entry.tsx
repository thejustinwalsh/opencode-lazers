import { render } from "solid-js/web"
import type { CodeReviewComparison } from "../../../src/code-review/contract.ts"
import { ScopeLine } from "../../../src/code-review/ui/integrations/scope-line.tsx"
import { PlanTargetLine } from "../../../src/code-review/ui/integrations/presentation.tsx"
import { IntegrationWindowSelect } from "../../../src/code-review/ui/integrations/window-select.tsx"

export function mount(
  root: HTMLElement,
  change: (value: string) => void,
  slide: (n: number) => void,
) {
  const comparison = {
    available: true,
    identity: { mode: "attempt", baseRevision: "a".repeat(40), headRevision: "b".repeat(40) },
  } as CodeReviewComparison
  return render(
    () => (
      <>
        <ScopeLine comparison={comparison} landed={false} />
        <PlanTargetLine association={{ status: "home" }} loading={false} refresh={() => {}} />
        <IntegrationWindowSelect
          label="Actual integration"
          options={[{ value: "one", label: "Landed · 12345678" }]}
          value="one"
          change={change}
          slide={slide}
        />
      </>
    ),
    root,
  )
}
