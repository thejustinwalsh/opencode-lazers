import { render } from "solid-js/web"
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
  }
}

registerHostSyntaxTheme()
const root = document.createElement("div")
document.body.append(root)
window.__dispose = render(
  () => (
    <ReviewCodeView
      label="Progressive source"
      items={window.__items}
      fallback={new Set()}
      mode="dark"
      mono="monospace"
      split={false}
      wrap={false}
      pool={undefined}
      header={(id) => <span>{id}</span>}
      onSelection={() => {}}
      onRendered={() => {}}
      ref={(handle) => (window.__handle = handle)}
    />
  ),
  root,
)
