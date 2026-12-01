import { For, Show } from "solid-js"
import type {
  CodeReviewAnchorLocation,
  CodeReviewComment,
  CodeReviewThread,
} from "../../discussions/contract.ts"
import { discussionLocationPresentation } from "./location-presentation.ts"

export function SelectedDiscussion(props: {
  thread: CodeReviewThread
  comparisonID: string
  location?: CodeReviewAnchorLocation
  locationLoading: boolean
  onToggleState(): void
  onNavigate(location: Extract<CodeReviewAnchorLocation, { status: "located" }>): void
  comments: readonly CodeReviewComment[]
  commentsHasMore: boolean
  commentsLoading: boolean
  commentDraft: string
  onCommentDraft(value: string): void
  onCommentsMore(): void
  onPostComment(): void
  correctionID: string
  onCorrectionID(value: string): void
  onLinkCorrection(): void
  onOpenCorrection(): void
  onPrepareDraft(intent: "ask" | "request-fix"): void
}) {
  return (
    <div class="lz-review-discussion">
      <div class="lz-review-discussion-heading">
        <strong>{props.thread.anchor.source.path}</strong>
        <button type="button" class="lz-review-link" onClick={props.onToggleState}>
          {props.thread.state === "open" ? "Resolve" : "Reopen"}
        </button>
      </div>
      <DiscussionAnchor
        thread={props.thread}
        comparisonID={props.comparisonID}
        location={props.location}
        locationLoading={props.locationLoading}
        onNavigate={props.onNavigate}
      />
      <DiscussionComments
        comments={props.comments}
        hasMore={props.commentsHasMore}
        loading={props.commentsLoading}
        draft={props.commentDraft}
        onDraft={props.onCommentDraft}
        onMore={props.onCommentsMore}
        onPost={props.onPostComment}
      />
      <CorrectionControl
        thread={props.thread}
        correctionID={props.correctionID}
        onCorrectionID={props.onCorrectionID}
        onLink={props.onLinkCorrection}
        onOpen={props.onOpenCorrection}
      />
      <div class="lz-review-discussion-drafts">
        <button type="button" class="lz-review-link" onClick={() => props.onPrepareDraft("ask")}>
          Prepare Architect question
        </button>
        <button
          type="button"
          class="lz-review-link"
          onClick={() => props.onPrepareDraft("request-fix")}
        >
          Prepare correction request
        </button>
      </div>
    </div>
  )
}

function DiscussionAnchor(props: {
  thread: CodeReviewThread
  comparisonID: string
  location?: CodeReviewAnchorLocation
  locationLoading: boolean
  onNavigate(location: Extract<CodeReviewAnchorLocation, { status: "located" }>): void
}) {
  const { thread } = props
  const { range, source } = thread.anchor
  const locationPresentation = () =>
    discussionLocationPresentation({
      location: props.location,
      loading: props.locationLoading,
      pinnedComparisonID: source.comparisonID,
      selectedComparisonID: props.comparisonID,
    })
  return (
    <>
      <p class="lz-review-discussion-anchor">
        {range.startLine === range.endLine
          ? `Line ${range.startLine}`
          : `Lines ${range.startLine}–${range.endLine}`}
        {" · "}
        {source.side}
        {" · "}
        {thread.anchor.excerpt}
      </p>
      <div class="lz-review-relocation" role="status" aria-live="polite">
        <Show when={locationPresentation().message}>{(message) => <span>{message()}</span>}</Show>
        <Show when={locationPresentation().canNavigate}>
          <button
            type="button"
            class="lz-review-link"
            onClick={() => {
              const location = props.location
              if (location?.status === "located") props.onNavigate(location)
            }}
          >
            Go to thread location
          </button>
        </Show>
        <Show when={!props.locationLoading && props.location?.status === "ambiguous"}>
          No unique evidence-backed location was found. The original anchor is unchanged.
        </Show>
        <Show when={!props.locationLoading && props.location?.status === "outdated"}>
          No exact-text relocation evidence was found. The original anchor is unchanged.
        </Show>
        <Show when={!props.locationLoading && props.location?.status === "unavailable"}>
          The pinned comparison or source is unavailable. No location was applied.
        </Show>
      </div>
    </>
  )
}

function DiscussionComments(props: {
  comments: readonly CodeReviewComment[]
  hasMore: boolean
  loading: boolean
  draft: string
  onDraft(value: string): void
  onMore(): void
  onPost(): void
}) {
  const moreAtEnd = (element: HTMLElement) => {
    if (
      props.hasMore &&
      !props.loading &&
      element.scrollTop + element.clientHeight >= element.scrollHeight - 24
    )
      props.onMore()
  }
  return (
    <>
      <div
        class="lz-review-comments"
        aria-label="Discussion comments, newest first"
        aria-live="polite"
        tabIndex={0}
        onScroll={(event) => moreAtEnd(event.currentTarget)}
        onWheel={(event) => {
          if (event.deltaY > 0) moreAtEnd(event.currentTarget)
        }}
        onKeyDown={(event) => {
          if (event.key === "End" || event.key === "PageDown" || event.key === "ArrowDown")
            moreAtEnd(event.currentTarget)
        }}
      >
        <For each={props.comments}>
          {(comment) => (
            <article class="lz-review-comment">
              <small>
                {comment.authorSessionID} · {new Date(comment.createdAt * 1000).toLocaleString()}
              </small>
              <p>{comment.body}</p>
            </article>
          )}
        </For>
      </div>
      <Show when={props.loading}>
        <span role="status">Loading comments…</span>
      </Show>
      <label class="lz-review-comment-label">
        Add comment
        <textarea
          value={props.draft}
          rows={3}
          onInput={(event) => props.onDraft(event.currentTarget.value)}
        />
      </label>
      <button
        type="button"
        class="lz-review-link"
        disabled={!props.draft.trim()}
        onClick={props.onPost}
      >
        Post comment
      </button>
    </>
  )
}

function CorrectionControl(props: {
  thread: CodeReviewThread
  correctionID: string
  onCorrectionID(value: string): void
  onLink(): void
  onOpen(): void
}) {
  return (
    <div class="lz-review-correction">
      <Show when={props.thread.correctionTaskID}>
        {(correction) => (
          <>
            <span>Correction {correction().slice(0, 8)}</span>
            <button type="button" class="lz-review-link" onClick={props.onOpen}>
              Open corrective integration
            </button>
          </>
        )}
      </Show>
      <Show when={!props.thread.correctionTaskID}>
        <label>
          Correction task ID
          <input
            value={props.correctionID}
            onInput={(event) => props.onCorrectionID(event.currentTarget.value)}
          />
        </label>
        <button
          type="button"
          class="lz-review-link"
          disabled={!props.correctionID.trim()}
          onClick={props.onLink}
        >
          Link correction
        </button>
      </Show>
    </div>
  )
}
