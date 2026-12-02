import { createKeyed, createLatest, usePanel } from "@opencode/plugin/gui"
import type { PanelProps, SetupContext } from "@opencode/plugin/gui"
import {
  For,
  Match,
  Show,
  Switch,
  batch,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  untrack,
} from "solid-js"
import type { JSX } from "solid-js"
import type { CodeReviewComparison, CodeReviewMode } from "../contract.ts"
import { resolvePanelProject } from "../../panel-project.ts"
import { DetailsPane } from "../../details-pane.tsx"
import { storedState } from "../../details-pane.ts"
import { Disclosure, Identifiers } from "../../details/index.ts"
import { createPanelStatus, PanelStatus } from "../../panel-status.tsx"
import { lineSpan } from "./model/anchor.ts"
import type { ReviewRequest } from "./model/anchor.ts"
import { effectiveReviewStatus, splitPath } from "./model/files.ts"
import type { ReviewFile } from "./model/files.ts"
import { fromLineSelection, fromTextSelection } from "./model/selection.ts"
import type { CodeSelection } from "./model/selection.ts"
import { FILE_HEADER_HEIGHT, ReviewCodeView } from "./renderer/code-view.tsx"
import type { ReviewCodeViewHandle } from "./renderer/code-view.tsx"
import { acquireHighlighter } from "./renderer/highlighter.ts"
import { ReviewSession } from "./session.ts"
import type { FileView } from "./session.ts"
import { reviewDiscussHost } from "./adapters/discussion.ts"
import { initialReviewView, reviewStores } from "./state.ts"
import { selectedResolveRequest } from "./model/request.ts"
import type { Revision } from "./model/request.ts"
import { sinceBaseChoices, sinceBaseRequest, sinceBaseValue } from "./model/since-options.ts"
import { reviewModeOptions } from "./model/mode-options.ts"
import type { ReviewOpenRequest, ReviewView } from "./state.ts"
import { rpcReviewTransport } from "./transport.ts"
import type { ReviewTransport } from "./transport.ts"
import { createFindings, FindingsPanel } from "./findings/panel.tsx"
import type { FindingLocation } from "../findings/contract.ts"
import { IntegratedTargetLine, PlanTargetLine, TargetLine } from "./integrations/presentation.tsx"
import { ScopeLine } from "./integrations/scope-line.tsx"
import { planScopeComparison } from "./integrations/scope-selection.ts"
import { integrationOptions as makeIntegrationOptions } from "./integrations/label.ts"
import { resolvePlanScopeAssociation } from "./integrations/plan-scope.ts"
import { createIntegrationCatalog } from "./integrations/catalog.ts"
import { createSinceHeadSelection } from "./integrations/since-head-selection.ts"
import { createRetainedChoices } from "./loading/retained-choices.ts"
import { markReviewedForTask } from "./adapters/mark-reviewed.ts"
import { createDeferredMeasurement } from "./loading/deferred-measurement.ts"
import { applyReviewTarget } from "./loading/navigation.ts"
import { createNavigationArbiter } from "./loading/navigation-arbiter.ts"
import {
  comparisonSelectionMismatch,
  reviewTargetIsOutdated,
  selectedReviewComparison,
} from "./adapters/comparison-selection.ts"
import { ReviewControls } from "./components/review-controls.tsx"
import { readingImportance } from "./reading/importance.ts"
import { createChangeSteps } from "./reading/change-steps.ts"
import { ReadingFileRow } from "./reading/file-row.tsx"
import { exactSymbolForRange } from "./sections/loading.ts"
import { navigateToCorrectiveIntegration } from "./discussions/correction-navigation.ts"
import { reviewThreadRequestID } from "./discussions/request-id.ts"
import { selectionAnchor } from "./discussions/selection-anchor.ts"
import { prepareDiscussionDraft as prepareReviewDiscussionDraft } from "./discussions/draft-preparation.ts"
import { selectedThreadForAnchor } from "./discussions/selected-thread.ts"
import { DiscussionList } from "./components/discussion-list.tsx"
import type { CodeReviewThread } from "../discussions/contract.ts"

export type ReviewContext = SetupContext<{ stores: typeof reviewStores }>

export type ReviewOpeners = {
  openReview?(session: PanelProps["session"], target: ReviewOpenRequest): void
  openTask(
    session: PanelProps["session"],
    target: { projectDirectory: string; taskID: string },
  ): void
  openTasks(session: PanelProps["session"]): void
}

/** Width at which the base and head panes sit side by side. */
const SPLIT_WIDTH = 720

/** Why a mode has nothing to resolve, in the reader's words. */
function missingReason(mode: CodeReviewMode) {
  if (mode === "plan") return "This task is not in a plan."
  if (mode === "since") return "Since review needs two attempts with recorded work."
  return "This task has no attempt with recorded work yet."
}

const STATUS_GLYPH: Record<ReviewFile["status"], { glyph: string; word: string }> = {
  added: { glyph: "+", word: "Added" },
  deleted: { glyph: "−", word: "Deleted" },
  modified: { glyph: "•", word: "Modified" },
  conflicted: { glyph: "!", word: "Conflicted" },
  unavailable: { glyph: "?", word: "Unavailable" },
  unchanged: { glyph: "", word: "Unchanged" },
}

function Counts(props: { view: FileView }) {
  return (
    <Show when={props.view.phase === "ready" ? props.view : undefined}>
      {(ready) => (
        <span class="lz-review-counts">
          <Show when={ready().sectionState !== "ready" && ready().sectionState !== "loading"}>
            <span
              class="lz-review-file-note"
              title="Structural sections are unavailable; the source remains readable as a line diff."
            >
              Sections unavailable
            </span>
          </Show>
          <Show when={ready().added > 0}>
            <span class="lz-review-added">+{ready().added}</span>
          </Show>
          <Show when={ready().removed > 0}>
            <span class="lz-review-removed">−{ready().removed}</span>
          </Show>
        </span>
      )}
    </Show>
  )
}

function attemptLabel(revision: Revision) {
  return `Attempt ${revision.attemptNumber}`
}

export function ReviewPanel(
  props: PanelProps & { ctx: ReviewContext; openers: ReviewOpeners },
): JSX.Element {
  const ctx = props.ctx
  const Ui = ctx.ui
  const frame = usePanel()

  const location = createLatest(
    () => {
      if (!frame.visible() || !props.session.location || !props.session.directory) return undefined
      return {
        client: props.session.server.client,
        server: props.session.server.id,
        session: props.session.id,
        directory: props.session.directory,
      }
    },
    async (value, signal) => ({
      ...value,
      ...(await resolvePanelProject(value.client, value.directory, signal, value.session)),
    }),
  )
  const current = () => {
    const value = location.latest
    return value && value.session === props.session.id && value.server === props.session.server.id
      ? value
      : undefined
  }
  const contextKey = () => {
    const value = current()
    return value
      ? JSON.stringify([value.server, value.session, value.projectID, value.project])
      : undefined
  }
  const store = () => ctx.stores.reviewView(props.session)
  const view = (): ReviewView => {
    const value = current()
    return value ? (store().value?.projects[value.project] ?? initialReviewView) : initialReviewView
  }
  const save = (change: Partial<ReviewView>) => {
    const value = current()
    if (!value) return
    store().update((draft) => {
      draft.projects[value.project] = {
        ...(draft.projects[value.project] ?? initialReviewView),
        ...change,
      }
    })
  }

  // One transport per project location; it aborts with the location.
  const [transport, setTransport] = createSignal<ReviewTransport>()
  const [retries, setRetries] = createSignal(0)
  createKeyed(
    () => {
      const value = current()
      return value
        ? { value, key: `${value.server}\u0000${value.session}\u0000${value.project}` }
        : undefined
    },
    ({ value }) => {
      const controller = new AbortController()
      setTransport(
        rpcReviewTransport({
          client: value.client as unknown as Parameters<typeof rpcReviewTransport>[0]["client"],
          sessionID: value.session,
          projectID: value.projectID,
          projectDirectory: value.project,
          signal: controller.signal,
        }),
      )
      onCleanup(() => {
        controller.abort()
        setTransport(undefined)
      })
    },
    { equals: (a, b) => a.key === b.key, otherwise: () => setTransport(undefined) },
  )

  // Narrow memos: saving the reader's scroll position must not refetch the task or comparison.
  const taskID = createMemo(() => view().taskID)
  const selectedIntegrationID = createMemo(() => view().integrationID)
  const pinnedTarget = createMemo(() => view().target, undefined, {
    equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  })
  const chosen = createMemo(() => view().request, undefined, {
    equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  })
  const task = createLatest(
    () => {
      const t = transport()
      const id = taskID()
      return t && id ? { t, id, retry: retries() } : undefined
    },
    ({ t, id }, signal) => t.task(id, signal),
  )
  const latestTaskComparison = createLatest(
    () => {
      const t = transport()
      const id = taskID()
      return t && id ? { t, id, retry: retries() } : undefined
    },
    async ({ t, id, retry }, signal) => ({
      key: `${id}\u0000${retry}`,
      comparison: await t.resolve({ taskID: id, mode: "task" }, signal),
    }),
  )
  const choices = createRetainedChoices({
    transport,
    taskID: () => taskID() ?? "",
    refresh: () => retries(),
  })
  const history = choices.history
  const revisions = choices.revisions
  const latestRetainedAttemptID = () => {
    const id = taskID()
    const latest = latestTaskComparison.latest
    return latest?.key === `${id}\u0000${retries()}` && latest.comparison.identity.taskID === id
      ? latest.comparison.identity.attemptID
      : null
  }
  const request = createMemo(
    () =>
      selectedResolveRequest({
        taskID: taskID() ?? undefined,
        request: chosen(),
        task: task.latest,
        revisions: revisions(),
        latestRetainedAttemptID: latestRetainedAttemptID(),
        latestComparisonLoading: latestTaskComparison.loading,
      }),
    undefined,
    { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  )
  const comparison = createLatest(
    () => {
      const t = transport()
      const input = request()
      return t &&
        input &&
        (input.mode !== "task" || input.comparisonID !== undefined) &&
        !selectedIntegrationID()
        ? { t, input, key: JSON.stringify(input), retry: retries() }
        : undefined
    },
    async ({ t, input, key, retry }, signal) => ({
      key: `${key}\u0000${retry}`,
      comparison: await t.resolve(input, signal),
    }),
  )
  const latestTaskResult = () => {
    const id = taskID()
    const latest = latestTaskComparison.latest
    return id && latest?.key === `${id}\u0000${retries()}` ? latest.comparison : undefined
  }
  const selectedComparisonResult = () => {
    const integrationID = selectedIntegrationID()
    if (integrationID) {
      const latest = integratedComparison.latest
      return latest?.key === `${taskID()}\u0000${integrationID}`
        ? latest.result.comparison
        : undefined
    }
    const input = request()
    if (!input) return undefined
    if (input.mode === "task" && !input.comparisonID) return latestTaskResult()
    const latest = comparison.latest
    return latest?.key === `${JSON.stringify(input)}\u0000${retries()}`
      ? latest.comparison
      : undefined
  }
  const selectedComparison = () => {
    return selectedReviewComparison({
      resolved: selectedComparisonResult(),
      projectID: current()?.projectID,
      taskID: taskID(),
      integrationID: selectedIntegrationID(),
      integrationKey: integratedComparison.latest?.key,
      request: request(),
      revisions: revisions(),
      baselines: choices.baselines(),
    })
  }
  const comparisonMismatch = () => {
    return comparisonSelectionMismatch({
      resolved: selectedComparisonResult(),
      projectID: current()?.projectID,
      taskID: taskID(),
      integrationID: selectedIntegrationID(),
      integrationKey: integratedComparison.latest?.key,
      request: request(),
      revisions: revisions(),
      baselines: choices.baselines(),
    })
  }
  const comparisonLoading = () =>
    selectedIntegrationID()
      ? integratedComparison.loading
      : request()?.mode === "task" && !request()?.comparisonID
        ? latestTaskComparison.loading
        : comparison.loading
  const comparisonError = () =>
    selectedIntegrationID()
      ? integratedComparison.error
      : request()?.mode === "task" && !request()?.comparisonID
        ? latestTaskComparison.error
        : comparison.error
  const targetIsOutdated = () => {
    return reviewTargetIsOutdated({
      resolved: selectedComparisonResult(),
      projectID: current()?.projectID,
      taskID: taskID(),
      integrationID: selectedIntegrationID(),
      integrationKey: integratedComparison.latest?.key,
      request: request(),
      revisions: revisions(),
      baselines: choices.baselines(),
      target: pinnedTarget(),
      loading: comparisonLoading(),
    })
  }
  const lineage = createLatest(
    () => {
      const t = transport()
      const id = taskID()
      return t?.lineage && id ? { t, id } : undefined
    },
    ({ t, id }, signal) => t.lineage!(id, signal),
  )
  const integrationCatalog = createIntegrationCatalog({
    taskID,
    transport: () => transport()?.integrations,
  })
  const integrationEntries = integrationCatalog.entries
  const integratedComparison = createLatest(
    () => {
      const t = transport()
      const id = taskID()
      const integrationID = selectedIntegrationID()
      return t?.integrations && id && integrationID
        ? { t, id, integrationID, key: `${id}\u0000${integrationID}` }
        : undefined
    },
    async ({ t, id, integrationID, key }, signal) => ({
      key,
      result: await t.integrations!.resolve(id, integrationID, signal),
    }),
  )
  const selectedPlanScopeComparison = createMemo(() =>
    planScopeComparison({
      resolved: selectedComparisonResult(),
      projectID: current()?.projectID,
      taskID: taskID(),
      integrationID: selectedIntegrationID(),
      integrationKey: integratedComparison.latest?.key,
      request: request(),
      revisions: revisions(),
      baselines: choices.baselines(),
      loading: comparisonLoading(),
      outdated: targetIsOutdated(),
    }),
  )
  const planScopeAssociation = createLatest(
    () => {
      const resolved = selectedPlanScopeComparison()
      const t = transport()
      const projectID = current()?.projectID
      return request()?.mode === "plan" &&
        !selectedIntegrationID() &&
        resolved &&
        projectID &&
        t?.integrations
        ? {
            resolved,
            projectID,
            integrations: t.integrations,
            key: JSON.stringify([
              contextKey(),
              resolved.identity.comparisonID,
              projectID,
              request(),
              retries(),
            ]),
          }
        : undefined
    },
    async ({ resolved, projectID, integrations, key }, signal) => ({
      key,
      association: await resolvePlanScopeAssociation({
        comparison: resolved,
        projectID,
        integrations,
        signal,
      }),
    }),
  )
  const currentPlanScopeAssociation = () => {
    const resolved = selectedPlanScopeComparison()
    const projectID = current()?.projectID
    const latest = planScopeAssociation.latest
    const key =
      resolved && projectID
        ? JSON.stringify([
            contextKey(),
            resolved.identity.comparisonID,
            projectID,
            request(),
            retries(),
          ])
        : undefined
    return key && latest?.key === key ? latest.association : undefined
  }
  const planScopeError = () => {
    const error = planScopeAssociation.error ?? comparisonError()
    return error ? (error instanceof Error ? error.message : String(error)) : undefined
  }

  // One session per resolved comparison; a newer comparison replaces it and aborts its reads.
  const [session, setSession] = createSignal<ReviewSession>()
  createKeyed(
    () => {
      const t = transport()
      const resolved = selectedComparison()
      const id = taskID()
      return t &&
        !comparisonLoading() &&
        !targetIsOutdated() &&
        resolved &&
        resolved.available &&
        resolved.identity.taskID === id
        ? { t, resolved, key: `${resolved.identity.comparisonID}\u0000${retries()}` }
        : undefined
    },
    ({ t, resolved }) => {
      const controller = new AbortController()
      const next = new ReviewSession(t, resolved, controller.signal)
      setSession(next)
      void next.load()
      onCleanup(() => {
        controller.abort()
        setSession(undefined)
      })
    },
    { equals: (a, b) => a.key === b.key, otherwise: () => setSession(undefined) },
  )

  // Renderer: highlight workers live while the panel is mounted.
  const highlighter = acquireHighlighter()
  const [highlightState, setHighlightState] = createSignal(highlighter.state())
  const stopHighlightState = highlighter.subscribe(setHighlightState)
  onCleanup(() => {
    stopHighlightState()
    highlighter.release()
  })
  const [handle, setHandle] = createSignal<ReviewCodeViewHandle>()
  const [width, setWidth] = createSignal(0)
  const resize = createDeferredMeasurement(requestAnimationFrame, cancelAnimationFrame, setWidth)
  const observer = new ResizeObserver(([entry]) => resize.measure(entry?.contentRect.width ?? 0))
  onCleanup(() => {
    observer.disconnect()
    resize.dispose()
  })
  const split = () => {
    const layout = view().layout ?? "auto"
    return layout === "split" || (layout === "auto" && width() >= SPLIT_WIDTH)
  }

  createEffect(() => {
    const s = session()
    const h = handle()
    if (s && h) s.onItem = (item) => h.updateItem(item)
  })

  // Selection: a gutter selection from Pierre, or text selected in the code.
  const traversal = createChangeSteps({
    session,
    handle,
    selection: () => selection(),
    topPath: (h) => topPathOf(h) || lastTop,
    begin: () => beginNavigation(true),
  })
  const [selection, setSelection] = createSignal<CodeSelection>()
  createEffect(
    on(session, () => {
      traversal.reset()
      setSelection(undefined)
    }),
  )
  const onPointerUp = () => {
    const h = handle()
    const container = h?.container()
    if (!container) return
    const text = fromTextSelection(container, itemOf)
    if (text) select(text)
  }
  const itemOf = (host: Element) => {
    const path = host.getAttribute("data-lz-review-source-path")
    return path && session()?.file(path) ? path : undefined
  }
  const select = (next: CodeSelection | undefined) => {
    traversal.reset()
    setSelection(next)
    if (next && !(view().open ?? false)) save({ open: true })
  }

  const anchor = createMemo(() => selectionAnchor(session(), selection()))

  const reference = () => task.latest?.reference || view().reference || ""
  const title = () => task.latest?.title || selectedComparison()?.taskTitle || ""
  const [notice, setNotice] = createSignal("")
  const [markingReviewed, setMarkingReviewed] = createSignal(false)
  const markReviewed = async () => {
    const t = transport()
    const ownerTaskID = taskID()
    const resolved = selectedComparison()
    if (!t || !ownerTaskID || !resolved?.available || markingReviewed()) return
    setMarkingReviewed(true)
    try {
      await markReviewedForTask({
        transport: t,
        comparison: resolved,
        taskID: ownerTaskID,
        signal: ctx.signal,
        currentTaskID: () => taskID(),
        currentTransport: () => transport(),
        addBaseline: choices.addBaseline,
        onSuccess: () =>
          setNotice("This comparison is marked as reviewed. This does not approve the task."),
        onError: (error) =>
          setNotice(
            `Could not mark this comparison reviewed: ${error instanceof Error ? error.message : String(error)}`,
          ),
      })
    } finally {
      setMarkingReviewed(false)
    }
  }
  const createDiscussion = async (): Promise<CodeReviewThread | undefined> => {
    const t = transport()
    const pinned = anchor()
    if (!t?.discussions || !pinned?.range) {
      setNotice("Select readable source text before starting a discussion.")
      return undefined
    }
    const comparisonID = pinned.source.comparisonID
    try {
      const [symbol, requestID] = await Promise.all([
        exactSymbolForRange(t, pinned.source, pinned.range, ctx.signal).catch(() => undefined),
        reviewThreadRequestID(pinned.source, pinned.range),
      ])
      const thread = await t.discussions.createThread(
        {
          source: pinned.source,
          range: pinned.range,
          ...(symbol ? { symbol } : {}),
          requestID,
        },
        ctx.signal,
      )
      if (selectedComparison()?.identity.comparisonID !== comparisonID) {
        setNotice(
          "The discussion was created on its pinned source; the selected comparison changed.",
        )
        return thread
      }
      save({ discussionThreadID: thread.id, open: true })
      setNotice("Discussion created from the server-pinned source.")
      return thread
    } catch (error) {
      setNotice(
        `Could not start discussion: ${error instanceof Error ? error.message : String(error)}`,
      )
      return undefined
    }
  }
  const prepareDiscussionDraft = async (
    thread: CodeReviewThread,
    intent: "ask" | "request-fix",
  ) => {
    const discussions = transport()?.discussions
    if (!discussions) {
      setNotice("Durable review discussions are unavailable.")
      return
    }
    setNotice(
      await prepareReviewDiscussionDraft({
        discussions,
        host: reviewDiscussHost(ctx),
        serverID: props.session.server.id,
        thread,
        intent,
        title: title(),
        origin: ctx.id,
        signal: ctx.signal,
      }),
    )
  }
  const discuss = async (intent: "ask" | "request-fix") => {
    const pinned = anchor()
    const discussions = transport()?.discussions
    const thread =
      (await selectedThreadForAnchor({
        discussions,
        threadID: view().discussionThreadID,
        anchor: pinned,
        signal: ctx.signal,
      })) ?? (await createDiscussion())
    if (thread) await prepareDiscussionDraft(thread, intent)
  }
  const linkCorrection = async (threadID: string, correctionTaskID: string) => {
    const d = transport()?.discussions
    if (!d) throw new Error("Durable review discussions are unavailable")
    await d.linkCorrection(threadID, correctionTaskID, crypto.randomUUID(), ctx.signal)
    return d.getThread(threadID, ctx.signal)
  }
  const openCorrectionIntegration = async (thread: CodeReviewThread) => {
    const correctionTaskID = thread.correctionTaskID
    const integrations = transport()?.integrations
    const location = current()
    if (!correctionTaskID || !integrations || !location) return
    const message = await navigateToCorrectiveIntegration({
      transport: integrations,
      taskID: correctionTaskID,
      projectDirectory: location.project,
      threadID: thread.id,
      signal: ctx.signal,
      openReview: (target) => props.openers.openReview?.(props.session, target),
    })
    if (message) setNotice(message)
  }

  // A navigation (from Tasks, a link, a composer chip): show its file and lines once loaded.
  let navigationEpoch = 0
  const navigation = createNavigationArbiter()
  onCleanup(() => navigation.cancel())
  /** A newer navigation supersedes the last; only Previous/Next keeps its reached region. */
  const beginNavigation = (keepTraversal = false) => {
    navigationEpoch++
    if (!keepTraversal) traversal.reset()
    return navigation.next()
  }
  createEffect(() => {
    const s = session()
    const h = handle()
    const target = pinnedTarget()
    if (
      !s ||
      !h ||
      !target ||
      !s.complete() ||
      comparisonLoading() ||
      targetIsOutdated() ||
      (target.comparisonID && selectedComparison()?.identity.comparisonID !== target.comparisonID)
    )
      return
    const signal = beginNavigation()
    const epoch = navigationEpoch
    onCleanup(() => {
      if (navigationEpoch === epoch) {
        navigationEpoch++
        navigation.cancel()
      }
    })
    void applyReviewTarget({
      session: s,
      handle: h,
      target,
      signal,
      isCurrent: () =>
        !signal.aborted && navigationEpoch === epoch && session() === s && handle() === h,
      clearTarget: () => untrack(() => save({ target: null })),
      notify: setNotice,
      select,
    })
  })
  // Restore only the exact comparison and request; a missing file or side opens normally.
  let restored: { session: ReviewSession; handle: ReviewCodeViewHandle } | undefined
  let restoring: AbortSignal | undefined
  createEffect(() => {
    const s = session()
    const h = handle()
    const saved = untrack(() => view().reading)
    if (!s || !h || !s.complete() || (restored?.session === s && restored.handle === h)) return
    restored = { session: s, handle: h }
    if (
      !saved ||
      saved.comparisonID !== s.comparison.identity.comparisonID ||
      saved.requestKey !== JSON.stringify(untrack(() => view().request)) ||
      untrack(() => view().target)
    )
      return
    const file = s.file(saved.itemID)
    if (!file || !(saved.side === "deletions" ? file.base : file.head)) return
    const signal = beginNavigation()
    const epoch = navigationEpoch
    restoring = signal
    onCleanup(() => {
      if (restoring === signal) {
        restoring = undefined
        if (!signal.aborted) navigation.cancel()
      }
    })
    void s.ensureSource(saved.itemID, signal).then(() => {
      if (restoring === signal) restoring = undefined
      if (signal.aborted || session() !== s || handle() !== h || navigationEpoch !== epoch) return
      if (s.view(saved.itemID).phase !== "ready") return
      h.scrollTo({
        type: "line",
        id: saved.itemID,
        lineNumber: saved.line,
        side: saved.side,
        align: "start",
        offset: saved.offset - FILE_HEADER_HEIGHT,
      })
    })
  })
  let lastTop = ""
  const topPathOf = (h: ReviewCodeViewHandle, ids = h.renderedIDs()) =>
    ids.filter((id) => (h.topOf(id) ?? Infinity) <= h.scrollTop() + 1).at(-1) ?? ids[0] ?? ""
  let readingDirty = false
  const saveReading = () => {
    const s = session()
    const h = handle()
    if (
      !readingDirty ||
      !s ||
      !h ||
      h.navigationPending() ||
      restoring ||
      untrack(() => view().target)
    )
      return
    const line = h.visibleLine()
    if (!line) return
    readingDirty = false
    save({
      reading: {
        ...line,
        comparisonID: s.comparison.identity.comparisonID,
        requestKey: JSON.stringify(untrack(() => view().request)),
      },
    })
  }
  const onRendered = (ids: string[]) => {
    session()?.near(ids)
    const h = handle()
    if (!h) return
    const top = topPathOf(h, ids)
    if (top && top !== lastTop) {
      lastTop = top
      traversal.moved()
      save({ topPath: top })
    }
    saveReading()
  }

  // Next and previous change across files, from the row at the top of the view.
  const step = (direction: 1 | -1) => {
    void traversal.step(direction)
    if (untrack(() => view().target)) save({ target: null })
  }
  const jumpTo = (path: string) => {
    const s = session()
    const h = handle()
    if (!s || !h) return
    const signal = beginNavigation()
    if (untrack(() => view().target)) save({ target: null })
    void s.ensureSource(path, signal)
    h.scrollTo({ type: "item", id: path, align: "start" })
  }

  const findings = createFindings(session, transport)
  const jumpToFinding = async ({ source, range }: FindingLocation) => {
    const current = session()
    if (!current || source.comparisonID !== current.comparison.identity.comparisonID) return
    const signal = beginNavigation()
    if (untrack(() => view().target)) save({ target: null })
    const ready = await current.revealFindingSource(source, signal).catch(() => false)
    if (signal.aborted || session() !== current) return
    if (!ready) {
      setNotice("The finding's pinned source is unavailable. No location was applied.")
      return
    }
    save({
      target: {
        requestID: crypto.randomUUID(),
        path: source.path,
        side: source.side,
        comparisonID: source.comparisonID,
        pinned: true,
        ...(range ?? {}),
      },
    })
  }
  const hasContent = () => Boolean(session()?.files().length)
  const statusError = () => {
    const errors = [
      task.error,
      history.error,
      choices.reviewed.error,
      choices.historyMoreError(),
      choices.baselineMoreError(),
      comparisonError(),
      integrationCatalog.error(),
      session()?.error(),
    ].filter(Boolean)
    return errors.length ? String((errors[0] as Error)?.message ?? errors[0]) : undefined
  }
  const status = createPanelStatus(() => ({
    subject: "the review",
    hasContent: hasContent(),
    loading:
      Boolean(taskID()) &&
      (location.loading ||
        task.loading ||
        history.loading ||
        comparisonLoading() ||
        !(session()?.complete() ?? false)),
    ...(statusError() ? { error: statusError() } : {}),
  }))
  const retry = () => setRetries((count) => count + 1)

  function attemptOptions() {
    const options = revisions()
      .filter((revision) => revision.artifactRevision)
      .map((revision) => ({ value: revision.attemptID, label: attemptLabel(revision) }))
    const latest = latestRetainedAttemptID()
    const selected = chosen().attemptID ?? chosen().headAttemptID
    const additions = [latest, selected]
      .filter((id): id is string => Boolean(id) && !options.some((option) => option.value === id))
      .map((id) => ({
        value: id,
        label: id === latest ? "Newest retained attempt" : "Previously selected attempt",
      }))
    return [...additions, ...options]
  }
  const currentSinceBaseValue = () => sinceBaseValue(view().request)
  const sinceBaseOptions = () =>
    sinceBaseChoices({
      request: view().request,
      baselines: choices.baselines(),
      revisions: revisions(),
      attempts: attemptOptions(),
      implicitHeadAttemptID: latestRetainedAttemptID(),
    })
  const integrationOptions = () => {
    return makeIntegrationOptions(integrationEntries(), selectedIntegrationID())
  }
  const chooseIntegration = (integrationID: string) =>
    save({ integrationID: integrationID || undefined, topPath: "", reading: undefined })
  const selectedIntegratedResult = () => {
    const integrationID = selectedIntegrationID()
    const latest = integratedComparison.latest
    return integrationID &&
      selectedComparison() &&
      !comparisonLoading() &&
      !targetIsOutdated() &&
      latest?.key === `${taskID()}\u0000${integrationID}`
      ? latest.result
      : undefined
  }
  const modeOptions = createMemo(() => {
    return reviewModeOptions({
      artifactCount: revisions().filter((revision) => revision.artifactRevision).length,
      attemptCount: attemptOptions().length,
      reviewedCount: choices.baselines().length,
      hasMoreHistory: choices.historyHasMore(),
      hasMoreReviewed: choices.baselinesHasMore(),
      hasLatestRetained: Boolean(latestRetainedAttemptID()),
      hasPlan: Boolean(task.latest?.planID),
    })
  })
  const chooseSinceBase = (value: string) => {
    const next = sinceBaseRequest({
      value,
      request: chosen(),
      baselines: choices.baselines(),
      revisions: revisions(),
      implicitHeadAttemptID: latestRetainedAttemptID(),
    })
    if (next) setRequest(next)
  }
  const setRequest = (next: ReviewRequest) =>
    batch(() =>
      save({
        request: { ...next, comparisonID: undefined },
        integrationID: undefined,
        topPath: "",
        reading: undefined,
      }),
    )
  const sinceHead = createSinceHeadSelection({
    taskID,
    contextKey,
    mode: () => chosen().mode,
    request: chosen,
    baselines: choices.baselines,
    revisions,
    attempts: attemptOptions,
    integrations: integrationEntries,
    locate: integrationCatalog.locate,
    transport,
    refresh: retries,
    apply: setRequest,
  })
  const sinceHeadOptions = sinceHead.options
  const sinceHeadNotice = sinceHead.notice
  const sinceHeadSelection = sinceHead.selectedValue
  const chooseSinceHead = sinceHead.choose

  const fileHeader = (path: string) => {
    const s = session()
    if (!s) return <div />
    const file = () => s.file(path)
    const state = () => s.view(path)
    const name = () => splitPath(path)
    const importance = () => {
      const current = file()
      return current ? readingImportance(current) : undefined
    }
    const status = () => effectiveReviewStatus(file()?.status, state().phase === "unavailable")
    return (
      <div
        class="lz-review-file-header"
        data-lz-review-header={path}
        data-reading-importance={importance()?.label}
      >
        <span
          class="lz-review-status"
          data-status={status()}
          title={STATUS_GLYPH[status()].word}
          aria-label={STATUS_GLYPH[status()].word}
        >
          {STATUS_GLYPH[status()].glyph}
        </span>
        <span
          class="lz-review-file-name"
          title={`${path} — ${importance()?.rationale ?? "Changed file"}`}
          aria-description={importance()?.rationale}
        >
          {name().name}
        </span>
        <span class="lz-review-file-folder">{name().folder}</span>
        <Switch>
          <Match when={state().phase === "waiting" || state().phase === "loading"}>
            <span class="lz-review-file-note" role="status">
              {state().phase === "loading" ? "Loading source" : "Waiting to load source"}
            </span>
          </Match>
          <Match when={state().phase === "ready"}>
            <Show
              when={
                state().phase === "ready" &&
                (state() as Extract<FileView, { phase: "ready" }>).engine === "line"
              }
            >
              <span
                class="lz-review-engine"
                title={
                  (state() as Extract<FileView, { phase: "ready" }>).degraded ??
                  "Line diff: Difftastic's structural comparison is not available for this file."
                }
                aria-label="Line diff"
              >
                ≈
              </span>
            </Show>
            <Counts view={state()} />
          </Match>
          <Match when={state().phase === "opaque"}>
            <span class="lz-review-file-note">Not text</span>
          </Match>
          <Match when={state().phase === "failed"}>
            <button type="button" class="lz-review-link" onClick={() => void s.retry(path)}>
              Retry
            </button>
          </Match>
        </Switch>
      </div>
    )
  }

  const selectionHeader = () => {
    const pinned = anchor()
    if (!pinned) return undefined
    const name = splitPath(pinned.source.path).name
    const side = pinned.source.side === "base" ? "before" : "after"
    return (
      <span class="lz-review-selection-title">
        <span class="lz-review-mono">{name}</span> · {lineSpan(pinned)} · {side}
      </span>
    )
  }

  createEffect(() => {
    if (view().discussionThreadID && !view().open) save({ open: true })
  })

  return (
    <div
      class="lz-review"
      ref={(element) => observer.observe(element)}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
        const target = event.target as HTMLElement
        if (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return
        if (event.key === "j") step(1)
        else if (event.key === "k") step(-1)
        else return
        event.preventDefault()
      }}
    >
      <header class="lz-review-header">
        <div class="lz-review-title-row">
          <Show when={reference()}>
            <button
              type="button"
              class="lz-review-reference lz-review-mono"
              title="Open task"
              onClick={() => {
                const value = current()
                const id = taskID()
                if (value && id)
                  props.openers.openTask(props.session, {
                    projectDirectory: value.project,
                    taskID: id,
                  })
              }}
            >
              {reference()}
            </button>
          </Show>
          <span class="lz-review-title" title={title()}>
            {title() || (taskID() ? "" : "Review")}
          </span>
          <Show when={taskID()}>
            <Ui.Menu
              label="Review options"
              trigger="icon"
              icon="outline-dots"
              placement="bottom-end"
              items={[
                {
                  label: "Paired panes when wide",
                  icon: view().layout === "auto" || !view().layout ? "check" : undefined,
                  onSelect: () => save({ layout: "auto" }),
                },
                {
                  label: "Always paired panes",
                  icon: view().layout === "split" ? "check" : undefined,
                  onSelect: () => save({ layout: "split" }),
                },
                {
                  label: "Always one column",
                  icon: view().layout === "unified" ? "check" : undefined,
                  onSelect: () => save({ layout: "unified" }),
                },
                { type: "separator" },
                {
                  label: view().wrap ? "Don't wrap lines" : "Wrap lines",
                  onSelect: () => save({ wrap: !view().wrap }),
                },
              ]}
            />
          </Show>
        </div>
        <Show when={taskID()}>
          <div class="lz-review-controls">
            <ReviewControls
              ui={Ui}
              mode={view().request.mode}
              request={view().request}
              modeOptions={modeOptions()}
              attemptOptions={attemptOptions()}
              sinceBaseOptions={sinceBaseOptions()}
              sinceHeadOptions={sinceHeadOptions()}
              sinceHeadNotice={sinceHeadNotice()}
              sinceHeadValue={sinceHeadSelection()}
              integrationOptions={integrationOptions()}
              integrationID={selectedIntegrationID()}
              slideIntegrations={integrationCatalog.slide}
              currentSinceBaseValue={currentSinceBaseValue()}
              latestAttemptID={latestRetainedAttemptID()}
              historyHasMore={choices.historyHasMore()}
              historyMoreLoading={choices.historyMoreLoading()}
              baselinesHasMore={choices.baselinesHasMore()}
              baselineMoreLoading={choices.baselineMoreLoading()}
              comparisonAvailable={Boolean(selectedComparison()?.available)}
              outdated={targetIsOutdated()}
              markingReviewed={markingReviewed()}
              setRequest={setRequest}
              chooseSinceBase={chooseSinceBase}
              chooseSinceHead={chooseSinceHead}
              chooseIntegration={chooseIntegration}
              loadMoreAttempts={() => void choices.loadMoreAttempts()}
              loadMoreBaselines={() => void choices.loadMoreBaselines()}
              markReviewed={() => void markReviewed()}
            />
            <ScopeLine comparison={selectedComparison()} landed={Boolean(selectedIntegrationID())}>
              <Show when={selectedIntegratedResult()}>
                {(result) => <IntegratedTargetLine result={result()} />}
              </Show>
              <Show when={chosen().mode === "plan" && !selectedIntegrationID()}>
                <PlanTargetLine
                  association={currentPlanScopeAssociation()}
                  loading={comparisonLoading() || planScopeAssociation.loading}
                  error={planScopeError()}
                  refresh={retry}
                />
              </Show>
              <Show when={chosen().mode !== "plan" && !selectedIntegrationID() && lineage.latest}>
                {(target) => <TargetLine target={target()} />}
              </Show>
            </ScopeLine>
            <span class="lz-review-spacer" />
            <Ui.Tooltip value="Previous change" keys={["K"]}>
              <Ui.IconButton
                icon="chevron-left"
                label="Previous change"
                variant="ghost"
                size="small"
                disabled={!session()}
                onClick={() => step(-1)}
              />
            </Ui.Tooltip>
            <Ui.Tooltip value="Next change" keys={["J"]}>
              <Ui.IconButton
                icon="chevron-right"
                label="Next change"
                variant="ghost"
                size="small"
                disabled={!session()}
                onClick={() => step(1)}
              />
            </Ui.Tooltip>
          </div>
        </Show>
      </header>

      <Switch>
        <Match when={!taskID()}>
          <div class="lz-review-empty">
            <p>Review shows a task's code changes. Open it from a task.</p>
            <Ui.Button
              variant="neutral"
              size="small"
              onClick={() => props.openers.openTasks(props.session)}
            >
              Open Tasks
            </Ui.Button>
          </div>
        </Match>
        <Match when={targetIsOutdated()}>
          <div class="lz-review-empty" role="status">
            <p>
              This pinned review comparison is unavailable or outdated. No newer comparison was
              opened at the pinned path or lines.
            </p>
            <Ui.Button
              size="small"
              variant="neutral"
              onClick={() => {
                save({ target: null })
                setNotice(
                  "The pinned location was not applied. Showing the selected comparison instead.",
                )
              }}
            >
              Continue to selected comparison
            </Ui.Button>
          </div>
        </Match>
        <Match when={comparisonMismatch()}>
          <div class="lz-review-empty" role="alert">
            <p>
              The server returned a comparison that does not match this project and selection.
              Nothing from it was opened.
            </p>
            <Ui.Button variant="neutral" size="small" onClick={retry}>
              Retry comparison
            </Ui.Button>
          </div>
        </Match>
        <Match when={request() === null}>
          <div class="lz-review-empty">
            <p>{missingReason(view().request.mode)}</p>
            <Show when={view().request.mode !== "task"}>
              <Ui.Button
                variant="neutral"
                size="small"
                onClick={() => setRequest({ mode: "task" })}
              >
                Review the task
              </Ui.Button>
            </Show>
          </div>
        </Match>
        <Match when={selectedComparisonResult() && !selectedComparisonResult()!.available}>
          <div class="lz-review-empty">
            <p>
              {selectedComparisonResult()?.unavailableReason ??
                "This comparison has no source to show."}
            </p>
            <Ui.Button variant="neutral" size="small" onClick={retry}>
              Refresh comparison
            </Ui.Button>
          </div>
        </Match>
        <Match when={true}>
          <DetailsPane
            ui={Ui}
            class="lz-review-split"
            open={storedState({ open: view().open, size: view().size }).open}
            size={storedState({ open: view().open, size: view().size }).size}
            onOpen={(open) => save({ open })}
            onSize={(size) => save({ size })}
            empty="Select lines to discuss them"
            disabled={!anchor() && !view().discussionThreadID}
            header={selectionHeader()}
            label="Resize selection details"
            actions={
              <Show when={anchor()}>
                <div class="lz-review-actions">
                  <Ui.Button size="small" variant="ghost" onClick={() => void createDiscussion()}>
                    Start discussion
                  </Ui.Button>
                  <Ui.Button
                    size="small"
                    variant="ghost"
                    icon="speech-bubble"
                    onClick={() => void discuss("ask")}
                  >
                    Ask Architect
                  </Ui.Button>
                  <Ui.Button
                    size="small"
                    variant="neutral"
                    icon="pencil-line"
                    onClick={() => void discuss("request-fix")}
                  >
                    Request fix
                  </Ui.Button>
                </div>
              </Show>
            }
            top={
              <div class="lz-review-top" data-panel-dimmed={status.dimmed()}>
                <Show when={notice()}>
                  <p class="lz-review-notice" role="status">
                    {notice()}
                  </p>
                </Show>
                <Show when={highlightState().degraded}>
                  <p class="lz-review-notice" role="status">
                    Syntax highlighting is degraded; the review remains readable.
                    <button
                      type="button"
                      class="lz-review-link"
                      onClick={() => highlighter.retry()}
                    >
                      Retry highlighting
                    </button>
                  </p>
                </Show>
                <PanelStatus ui={Ui} status={status} onRetry={retry} skeleton="rows" />
                <Show when={session()} keyed>
                  {(current) => {
                    const s = () => current
                    return (
                      <>
                        <FileList
                          session={s()}
                          open={view().files ?? false}
                          onToggle={() => save({ files: !(view().files ?? false) })}
                          onPick={jumpTo}
                        />
                        <Show when={transport()?.findings}>
                          <FindingsPanel findings={findings} jump={jumpToFinding} />
                        </Show>
                        <div class="lz-review-code" onPointerUp={onPointerUp}>
                          <ReviewCodeView
                            class="lz-review-scroller"
                            label={`Code changes of ${reference() || "the task"}`}
                            items={s().items()}
                            snapshot={() => s().currentItems()}
                            headerKey={s()}
                            fallback={s().fallback()}
                            mode={ctx.appearance.mode()}
                            mono={ctx.appearance.font("mono")}
                            split={split()}
                            wrap={view().wrap ?? false}
                            pool={highlightState().pool}
                            header={fileHeader}
                            onSelection={(range) => select(fromLineSelection(range))}
                            onFindingSelect={findings.select}
                            sectionRead={(pin) =>
                              view()
                                .readSectionPins?.split("\n")
                                .includes(`${s().comparison.identity.comparisonID}:${pin}`) ?? false
                            }
                            onSectionRead={(pin, read) => {
                              const key = `${s().comparison.identity.comparisonID}:${pin}`
                              const pins = (view().readSectionPins?.split("\n") ?? []).filter(
                                (entry) => entry !== key,
                              )
                              if (read) pins.push(key)
                              save({ readSectionPins: pins.slice(-500).join("\n") })
                            }}
                            onSectionSelect={(section) => {
                              save({
                                target: {
                                  requestID: crypto.randomUUID(),
                                  comparisonID: s().comparison.identity.comparisonID,
                                  path: section.sourcePath,
                                  side: section.side,
                                  startLine: section.range.startLine,
                                  endLine: section.range.endLine,
                                  startChar: section.range.startCol,
                                  endChar: section.range.endCol,
                                },
                              })
                            }}
                            onRendered={onRendered}
                            onScroll={() => {
                              readingDirty = true
                              saveReading()
                            }}
                            onNavigationSettled={saveReading}
                            onUserInput={() => {
                              navigationEpoch++
                              navigation.cancel()
                              traversal.reset()
                              if (untrack(() => view().target)) save({ target: null })
                            }}
                            ref={setHandle}
                          />
                        </div>
                      </>
                    )
                  }}
                </Show>
              </div>
            }
          >
            <Show when={anchor()}>
              {(pinned) => (
                <div class="lz-review-detail">
                  <Ui.Code content={pinned().excerpt} class="lz-review-excerpt" />
                  <Disclosure label="Identifiers">
                    <Identifiers
                      items={[
                        { label: "Path", value: pinned().source.path },
                        { label: "Side", value: pinned().source.side },
                        { label: "Object", value: pinned().source.revision },
                        { label: "Comparison", value: pinned().source.comparisonID },
                        ...(pinned().baseRevision
                          ? [{ label: "Base", value: pinned().baseRevision! }]
                          : []),
                        ...(pinned().headRevision
                          ? [{ label: "Head", value: pinned().headRevision! }]
                          : []),
                        ...(pinned().snapshotID
                          ? [{ label: "Snapshot", value: pinned().snapshotID! }]
                          : []),
                      ]}
                    />
                  </Disclosure>
                </div>
              )}
            </Show>
            <Show when={selectedComparison() && taskID()}>
              <DiscussionList
                transport={transport()?.discussions}
                taskID={taskID()!}
                comparisonID={selectedComparison()!.identity.comparisonID}
                selectedThreadID={view().discussionThreadID}
                onSelectThread={(discussionThreadID) => save({ discussionThreadID })}
                onPrepareDraft={(thread, intent) => void prepareDiscussionDraft(thread, intent)}
                onLinkCorrection={linkCorrection}
                onOpenCorrection={(thread) => void openCorrectionIntegration(thread)}
                onNavigate={(located) =>
                  save({
                    target: {
                      requestID: crypto.randomUUID(),
                      path: located.source.path,
                      side: located.source.side,
                      startLine: located.range.startLine,
                      endLine: located.range.endLine,
                      comparisonID: located.source.comparisonID,
                      pinned: true,
                    },
                    open: true,
                  })
                }
                notify={setNotice}
              />
            </Show>
          </DetailsPane>
        </Match>
      </Switch>
    </div>
  )

  function FileList(listProps: {
    session: ReviewSession
    open: boolean
    onToggle(): void
    onPick(path: string): void
  }) {
    const files = () => listProps.session.files()
    return (
      <div class="lz-review-files" data-open={listProps.open ? "true" : undefined}>
        <button
          type="button"
          class="lz-review-files-toggle"
          aria-expanded={listProps.open}
          onClick={() => listProps.onToggle()}
        >
          <Ui.Icon name={listProps.open ? "chevron-down" : "chevron-right"} size="small" />
          <span>
            {files().length} {files().length === 1 ? "file" : "files"}
          </span>
          <Show when={!listProps.session.complete()}>
            <span class="lz-review-file-note">loading</span>
          </Show>
        </button>
        <Show when={listProps.open}>
          <ul class="lz-review-file-list" role="list">
            <For each={files()}>
              {(file) => (
                <li>
                  <ReadingFileRow
                    file={file}
                    session={listProps.session}
                    onPick={listProps.onPick}
                  />
                </li>
              )}
            </For>
          </ul>
        </Show>
      </div>
    )
  }
}

export type { CodeReviewComparison }
