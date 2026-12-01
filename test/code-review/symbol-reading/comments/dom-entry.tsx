import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { SelectedDiscussion } from "../../../../src/code-review/ui/discussions/selected-discussion.tsx"
import type { CodeReviewThread } from "../../../../src/code-review/discussions/contract.ts"
import { DiscussionList } from "../../../../src/code-review/ui/components/discussion-list.tsx"
import type { ReviewDiscussionsTransport } from "../../../../src/code-review/ui/discussions/transport.ts"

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

const selected = { ...thread, id: "167d146b-3709-46c6-9959-c23ac5ba902b" }
const rows = (n: number, body: string) => ({
  comment_id: `167d146b-3709-46c6-9959-c23ac5ba902${n}`,
  thread_id: selected.id,
  author_session_id: "session",
  body,
  created_at: n,
})
let reads = 0
let releaseOlder: () => void = () => {}
const deferred = new Promise<void>((resolve) => {
  releaseOlder = resolve
})
const replyRoot = document.createElement("div")
document.body.append(replyRoot)
const errors: string[] = []
const transport = {
  threads: () => ({ next: async () => ({ rows: [], hasMore: false }), close: async () => {} }),
  getThread: async () => selected,
  comments: () => ({
    next: async () => {
      if (++reads === 1) return { rows: [rows(2, "newer")], hasMore: true }
      await deferred
      return { rows: [rows(1, "older")], hasMore: false }
    },
    close: async () => {},
  }),
  appendComment: async () => ({
    id: rows(3, "").comment_id,
    threadID: selected.id,
    authorSessionID: "session",
    body: "posted reply",
    createdAt: 3,
  }),
} as unknown as ReviewDiscussionsTransport
const close = render(
  () => (
    <DiscussionList
      transport={transport}
      taskID="task"
      comparisonID="comparison"
      selectedThreadID={selected.id}
      onSelectThread={() => {}}
      onPrepareDraft={() => {}}
      onLinkCorrection={async () => selected}
      onOpenCorrection={() => {}}
      onNavigate={() => {}}
      notify={(error) => errors.push(error)}
    />
  ),
  replyRoot,
)
Object.assign(window, {
  __replyFixture: {
    read: () => [...replyRoot.querySelectorAll(".lz-review-comment p")].map((p) => p.textContent),
    errors,
    close,
    releaseOlder,
    readCount: () => reads,
    page: () => replyRoot.querySelector(".lz-review-comments")?.dispatchEvent(new Event("scroll")),
    post: () => {
      const textarea = replyRoot.querySelector("textarea")!
      textarea.value = "posted reply"
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
      ;[...replyRoot.querySelectorAll("button")]
        .find((button) => button.textContent === "Post comment")
        ?.click()
    },
  },
})
