import { For, Show, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import type {
  CodeReviewAnchorLocation,
  CodeReviewThread,
  CodeReviewComment,
} from "../../discussions/contract.ts"
import type { ReviewDiscussionsTransport } from "../discussions/transport.ts"
import { commentFromStreamRow, threadFromStreamRow } from "../discussions/transport.ts"
import { SelectedDiscussion } from "../discussions/selected-discussion.tsx"

type DiscussionIntent = "ask" | "request-fix"

export function DiscussionList(props: {
  transport?: ReviewDiscussionsTransport
  taskID: string
  comparisonID: string
  selectedThreadID?: string
  onSelectThread(threadID: string): void
  onPrepareDraft(thread: CodeReviewThread, intent: DiscussionIntent): void
  onLinkCorrection(threadID: string, correctionTaskID: string): Promise<CodeReviewThread>
  onOpenCorrection(thread: CodeReviewThread): void
  onNavigate(location: Extract<CodeReviewAnchorLocation, { status: "located" }>): void
  notify(message: string): void
}) {
  const [threads, setThreads] = createSignal<CodeReviewThread[]>([])
  const [threadHasMore, setThreadHasMore] = createSignal(false)
  const [threadLoading, setThreadLoading] = createSignal(false)
  const [comments, setComments] = createSignal<CodeReviewComment[]>([])
  const [commentsHasMore, setCommentsHasMore] = createSignal(false)
  const [commentsLoading, setCommentsLoading] = createSignal(false)
  const [commentDrafts, setCommentDrafts] = createSignal(new Map<string, string>())
  const [draftRevision, setDraftRevision] = createSignal(0)
  const [correctionID, setCorrectionID] = createSignal("")
  const pendingCommentRequests = new Map<string, string>()
  const [location, setLocation] = createSignal<CodeReviewAnchorLocation>()
  const [locationLoading, setLocationLoading] = createSignal(false)
  const [threadReader, setThreadReader] = createSignal<
    ReturnType<ReviewDiscussionsTransport["threads"]> | undefined
  >()
  const [commentReader, setCommentReader] = createSignal<
    ReturnType<ReviewDiscussionsTransport["comments"]> | undefined
  >()
  let threadSignal: AbortSignal | undefined
  let commentSignal: AbortSignal | undefined
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())

  createEffect(() => {
    const transport = props.transport
    const taskID = props.taskID
    const comparisonID = props.comparisonID
    const controller = new AbortController()
    threadSignal = controller.signal
    const reader =
      transport && taskID ? transport.threads(taskID, comparisonID, controller.signal) : undefined
    setThreads([])
    setThreadHasMore(false)
    setThreadLoading(false)
    setThreadReader(reader)
    if (reader) untrack(() => void readThreads(reader, controller.signal, true))
    onCleanup(() => {
      controller.abort()
      if (threadSignal === controller.signal) threadSignal = undefined
      if (reader) void reader.close()
    })
  })

  const selectedThread = () => {
    const id = selectedThreadID()
    return id ? threads().find((thread) => thread.id === id) : undefined
  }
  const selectedThreadID = createMemo(() => props.selectedThreadID ?? threads()[0]?.id)

  createEffect(() => {
    const transport = props.transport
    const threadID = selectedThreadID()
    const controller = new AbortController()
    commentSignal = controller.signal
    const reader =
      transport && threadID ? transport.comments(threadID, controller.signal) : undefined
    setComments([])
    setCommentsHasMore(false)
    setCommentsLoading(false)
    setCommentReader(reader)
    if (reader) untrack(() => void readComments(reader, controller.signal))
    onCleanup(() => {
      controller.abort()
      if (commentSignal === controller.signal) commentSignal = undefined
      if (reader) void reader.close()
    })
  })

  createEffect(() => {
    const id = props.selectedThreadID
    const transport = props.transport
    if (!id || !transport || threads().some((thread) => thread.id === id)) return
    const controller = new AbortController()
    void transport
      .getThread(id, controller.signal)
      .then((thread) => {
        if (!controller.signal.aborted) {
          setThreads((current) =>
            current.some((entry) => entry.id === thread.id) ? current : [thread, ...current],
          )
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          props.notify(`Could not open the pinned discussion: ${messageOf(error)}`)
      })
    onCleanup(() => controller.abort())
  })

  createEffect(() => {
    const thread = selectedThread()
    const targetComparisonID = props.comparisonID
    const transport = props.transport
    if (!thread || !transport) {
      setLocation(undefined)
      return
    }
    const controller = new AbortController()
    setLocationLoading(true)
    if (thread.anchor.source.comparisonID === targetComparisonID) {
      setLocation({
        status: "located",
        source: thread.anchor.source,
        range: thread.anchor.range,
      })
      setLocationLoading(false)
    } else {
      setLocation(undefined)
      void transport
        .locateThread(thread.id, targetComparisonID, controller.signal)
        .then((result) => {
          if (!controller.signal.aborted) setLocation(result)
        })
        .catch((error) => {
          if (!controller.signal.aborted)
            props.notify(`Could not locate discussion in this comparison: ${messageOf(error)}`)
        })
        .finally(() => {
          if (!controller.signal.aborted) setLocationLoading(false)
        })
    }
    onCleanup(() => controller.abort())
  })

  const readThreads = async (
    reader: NonNullable<ReturnType<ReviewDiscussionsTransport["threads"]>>,
    signal: AbortSignal,
    replace = false,
  ) => {
    if (threadLoading()) return
    setThreadLoading(true)
    try {
      const page = await reader.next()
      if (signal.aborted) return
      const parsed = page.rows.map(threadFromStreamRow)
      setThreads((current) => {
        const merged = replace ? [] : [...current]
        const known = new Set(merged.map((thread) => thread.id))
        for (const thread of parsed) if (!known.has(thread.id)) merged.push(thread)
        return merged
      })
      setThreadHasMore(page.hasMore)
      if (replace && !props.selectedThreadID && parsed[0]) props.onSelectThread(parsed[0].id)
    } catch (error) {
      if (!signal.aborted) props.notify(`Could not load review discussions: ${messageOf(error)}`)
    } finally {
      if (!signal.aborted) setThreadLoading(false)
    }
  }

  const readComments = async (
    reader: NonNullable<ReturnType<ReviewDiscussionsTransport["comments"]>>,
    signal: AbortSignal,
  ) => {
    if (commentsLoading()) return
    setCommentsLoading(true)
    try {
      const page = await reader.next()
      if (signal.aborted) return
      const parsed = page.rows.map(commentFromStreamRow)
      setComments((current) => {
        const merged = [...current]
        const known = new Set(merged.map((comment) => comment.id))
        for (const comment of parsed)
          if (!known.has(comment.id)) {
            merged.push(comment)
            known.add(comment.id)
          }
        merged.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
        return merged
      })
      setCommentsHasMore(page.hasMore)
    } catch (error) {
      if (!signal.aborted) props.notify(`Could not load discussion comments: ${messageOf(error)}`)
    } finally {
      if (!signal.aborted) setCommentsLoading(false)
    }
  }

  const threadMore = () => {
    const reader = threadReader()
    if (reader && threadSignal) void readThreads(reader, threadSignal)
  }
  const commentsMore = () => {
    const reader = commentReader()
    if (reader && commentSignal) void readComments(reader, commentSignal)
  }

  const setThread = (thread: CodeReviewThread) =>
    setThreads((current) => current.map((entry) => (entry.id === thread.id ? thread : entry)))

  const toggleState = async (thread: CodeReviewThread) => {
    const transport = props.transport
    if (!transport) return
    try {
      const result = await transport.setThreadState(
        thread.id,
        thread.state === "open" ? "resolved" : "open",
        thread.revision,
        crypto.randomUUID(),
        lifetime.signal,
      )
      if (result.status === "updated") setThread(result.thread)
      else {
        setThread(result.current)
        props.notify("This discussion changed elsewhere; the current state has been refreshed.")
      }
    } catch (error) {
      props.notify(`Could not update discussion state: ${messageOf(error)}`)
    }
  }

  const updateCommentDraft = (threadID: string, value: string) => {
    const next = new Map(commentDrafts())
    next.set(threadID, value)
    setCommentDrafts(next)
    setDraftRevision((revision) => revision + 1)
  }

  const postComment = async (thread: CodeReviewThread) => {
    const transport = props.transport
    const body = commentDrafts().get(thread.id)?.trim()
    if (!transport || !body) return
    const key = `${thread.id}\u0000${body}`
    const requestID = pendingCommentRequests.get(key) ?? crypto.randomUUID()
    pendingCommentRequests.set(key, requestID)
    try {
      const comment = await transport.appendComment(thread.id, body, requestID, lifetime.signal)
      pendingCommentRequests.delete(key)
      if (commentDrafts().get(thread.id)?.trim() === body) updateCommentDraft(thread.id, "")
      if (selectedThreadID() === thread.id)
        setComments((current) =>
          current.some((entry) => entry.id === comment.id)
            ? current
            : [comment, ...current].sort(
                (a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id),
              ),
        )
    } catch (error) {
      props.notify(`Comment was not posted; your draft remains: ${messageOf(error)}`)
    }
  }

  const linkCorrection = async (thread: CodeReviewThread) => {
    const correctionTaskID = correctionID().trim()
    if (!correctionTaskID) return
    try {
      const updated = await props.onLinkCorrection(thread.id, correctionTaskID)
      setThread(updated)
      setCorrectionID("")
      props.notify("The same-goal correction is linked to this discussion.")
    } catch (error) {
      props.notify(`Could not link correction: ${messageOf(error)}`)
    }
  }

  return (
    <section class="lz-review-discussions" aria-label="Durable review discussions">
      <div class="lz-review-discussion-list" aria-label="Threads">
        <Show when={threads().length === 0 && !threadLoading()}>
          <p class="lz-review-file-note">No discussions on this comparison yet.</p>
        </Show>
        <For each={threads()}>
          {(thread) => (
            <button
              type="button"
              class="lz-review-discussion-thread"
              data-selected={selectedThreadID() === thread.id ? "true" : undefined}
              onClick={() => props.onSelectThread(thread.id)}
            >
              <span class="lz-review-mono">
                {thread.anchor.source.path}:{thread.anchor.range.startLine}
                {thread.anchor.range.endLine === thread.anchor.range.startLine
                  ? ""
                  : `–${thread.anchor.range.endLine}`}
              </span>
              <span>{thread.state === "open" ? "Open" : "Resolved"}</span>
            </button>
          )}
        </For>
        <Show when={threadHasMore()}>
          <button
            type="button"
            class="lz-review-link"
            disabled={threadLoading()}
            onClick={threadMore}
          >
            {threadLoading() ? "Loading discussions…" : "Older discussions"}
          </button>
        </Show>
      </div>
      <Show when={selectedThread()} keyed>
        {(thread) => (
          <SelectedDiscussion
            thread={thread}
            comparisonID={props.comparisonID}
            location={location()}
            locationLoading={locationLoading()}
            onToggleState={() => void toggleState(thread)}
            onNavigate={props.onNavigate}
            comments={comments()}
            commentsHasMore={commentsHasMore()}
            commentsLoading={commentsLoading()}
            commentDraft={(draftRevision(), commentDrafts().get(thread.id) ?? "")}
            onCommentDraft={(value) => updateCommentDraft(thread.id, value)}
            onCommentsMore={commentsMore}
            onPostComment={() => void postComment(thread)}
            correctionID={correctionID()}
            onCorrectionID={setCorrectionID}
            onLinkCorrection={() => void linkCorrection(thread)}
            onOpenCorrection={() => props.onOpenCorrection(thread)}
            onPrepareDraft={(intent) => props.onPrepareDraft(thread, intent)}
          />
        )}
      </Show>
    </section>
  )
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
