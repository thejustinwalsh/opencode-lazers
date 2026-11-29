import { render } from "solid-js/web"
import { createSignal, Show } from "solid-js"
import {
  ReviewCodeView,
  type ReviewCodeViewHandle,
  type ReviewItem,
} from "../../../src/code-review/ui/renderer/code-view.tsx"
import { registerHostSyntaxTheme } from "../../../src/code-review/ui/renderer/theme.ts"

declare global {
  interface Window {
    __items: ReviewItem[]
    __handle?: ReviewCodeViewHandle
    __dispose?: () => void
    __latest?: ReviewItem[]
    __setMounted?: (mounted: boolean) => void
    __settled?: number
  }
}

registerHostSyntaxTheme()
window.__settled = 0
const root = document.createElement("div")
document.body.append(root)
const [mounted, setMounted] = createSignal(true)
window.__setMounted = setMounted
window.__dispose = render(
  () => (
    <Show when={mounted()}>
      <ReviewCodeView
        label="Progressive source"
        items={window.__items}
        snapshot={() => window.__latest ?? window.__items}
        fallback={new Set()}
        mode="dark"
        mono="monospace"
        split={false}
        wrap={false}
        pool={undefined}
        header={(id) => <span>{id}</span>}
        onSelection={() => {}}
        onRendered={() => {}}
        onNavigationSettled={() => (window.__settled = (window.__settled ?? 0) + 1)}
        ref={(handle) => (window.__handle = handle)}
      />
    </Show>
  ),
  root,
)
