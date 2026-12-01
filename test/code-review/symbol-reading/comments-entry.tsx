import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { SelectedDiscussion } from "../../../src/code-review/ui/discussions/selected-discussion.tsx"
import type { CodeReviewThread } from "../../../src/code-review/discussions/contract.ts"

const thread = {
  id: "thread",
  state: "open",
  anchor: {
    source: { path: "example.ts", side: "base", comparisonID: "comparison" },
    range: { startLine: 1, endLine: 1 },
    excerpt: "example",
  },
} as CodeReviewThread
const [loading, setLoading] = createSignal(false)
let calls = 0
const root = document.createElement("div")
document.body.append(root)
render(
  () => (
    <SelectedDiscussion
      thread={thread}
      comparisonID="comparison"
      locationLoading={false}
      comments={[]}
      commentsHasMore={true}
      commentsLoading={loading()}
      commentDraft=""
      correctionID=""
      onToggleState={() => {}}
      onNavigate={() => {}}
      onCommentDraft={() => {}}
      onCommentsMore={() => {
        calls++
        setLoading(true)
      }}
      onPostComment={() => {}}
      onCorrectionID={() => {}}
      onLinkCorrection={() => {}}
      onOpenCorrection={() => {}}
      onPrepareDraft={() => {}}
    />
  ),
  root,
)
const comments = root.querySelector<HTMLElement>(".lz-review-comments")!
comments.dispatchEvent(new Event("scroll"))
comments.dispatchEvent(new Event("scroll"))
Object.assign(window, {
  __commentsResult: {
    calls,
    label: comments.getAttribute("aria-label"),
    hasOlderButton: [...root.querySelectorAll("button")].some((button) =>
      button.textContent?.includes("Older comments"),
    ),
  },
})
