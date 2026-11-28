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
import type { DiscussIntent, ReviewAnchor, ReviewRequest } from "./model/anchor.ts"
import { effectiveReviewStatus, sourceIdentity, splitPath } from "./model/files.ts"
import type { ReviewFile } from "./model/files.ts"
import { excerptOf } from "./model/source-text.ts"
import { fromLineSelection, fromTextSelection } from "./model/selection.ts"
import type { CodeSelection } from "./model/selection.ts"
import { ReviewCodeView } from "./renderer/code-view.tsx"
import type { ReviewCodeViewHandle } from "./renderer/code-view.tsx"
import { acquireHighlighter } from "./renderer/highlighter.ts"
import { ReviewSession } from "./session.ts"
import type { FileView } from "./session.ts"
import { discussReviewSelection, reviewDiscussHost } from "./adapters/discussion.ts"
import { initialReviewView, reviewStores } from "./state.ts"
import { selectedResolveRequest } from "./model/request.ts"
import type { Revision } from "./model/request.ts"
import {
  sinceBaseChoices,
  sinceBaseRequest,
  sinceBaseValue,
  sinceHeadChoices,
} from "./model/since-options.ts"
import { reviewModeOptions } from "./model/mode-options.ts"
import type { ReviewView } from "./state.ts"
import { rpcReviewTransport } from "./transport.ts"
import type { IntegrationTarget, ReviewTransport } from "./transport.ts"
import { createRetainedChoices } from "./loading/retained-choices.ts"
import { reviewPinState } from "./adapters/navigation.ts"
import { markReviewedForTask } from "./adapters/mark-reviewed.ts"
import { createDeferredMeasurement } from "./loading/deferred-measurement.ts"
import { applyReviewTarget } from "./loading/navigation.ts"
import { comparisonMatchesRequest } from "./adapters/comparison-request.ts"
import { ReviewControls } from "./components/review-controls.tsx"

export type ReviewContext = SetupContext<{ stores: typeof reviewStores }>

export type ReviewOpeners = {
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
      return t && input && input.mode !== "task"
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
    const input = request()
    if (!input) return undefined
    if (input.mode === "task") return latestTaskResult()
    const latest = comparison.latest
    return latest?.key === `${JSON.stringify(input)}\u0000${retries()}`
      ? latest.comparison
      : undefined
  }
  const selectedComparison = () => {
    const input = request()
    const resolved = selectedComparisonResult()
    return input &&
      resolved &&
      resolved.identity.projectID === current()?.projectID &&
      comparisonMatchesRequest(resolved, input, revisions(), choices.baselines())
      ? resolved
      : undefined
  }
  const comparisonMismatch = () => {
    const input = request()
    const resolved = selectedComparisonResult()
    return Boolean(
      input &&
      resolved &&
      (resolved.identity.projectID !== current()?.projectID ||
        !comparisonMatchesRequest(resolved, input, revisions(), choices.baselines())),
    )
  }
  const comparisonLoading = () =>
    request()?.mode === "task" ? latestTaskComparison.loading : comparison.loading
  const comparisonError = () =>
    request()?.mode === "task" ? latestTaskComparison.error : comparison.error
  const targetIsOutdated = () => {
    const target = view().target
    const resolved = selectedComparisonResult()
    const currentRequest = request()
    return (
      reviewPinState({
        pinnedTarget: Boolean(target?.pinned || target?.comparisonID),
        ...(target?.comparisonID ? { pinnedComparisonID: target.comparisonID } : {}),
        requestReady: currentRequest !== undefined,
        loading: comparisonLoading(),
        ...(resolved ? { resolved } : {}),
        requestMatches: Boolean(
          resolved &&
          currentRequest &&
          comparisonMatchesRequest(resolved, currentRequest, revisions(), choices.baselines()),
        ),
      }) === "outdated"
    )
  }
  const lineage = createLatest(
    () => {
      const t = transport()
      const id = taskID()
      return t?.lineage && id ? { t, id } : undefined
    },
    ({ t, id }, signal) => t.lineage!(id, signal),
  )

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
  const [selection, setSelection] = createSignal<CodeSelection>()
  createEffect(on(session, () => setSelection(undefined)))
  const onPointerUp = () => {
    const h = handle()
    const container = h?.container()
    if (!container) return
    const text = fromTextSelection(container, itemOf)
    if (text) select(text)
  }
  const itemOf = (host: Element) => {
    const container = handle()?.container()
    if (!container) return undefined
    for (const id of handle()?.renderedIDs() ?? []) {
      const header = container.querySelector(`[data-lz-review-header="${CSS.escape(id)}"]`)
      if (header && host.contains(header)) return id
    }
    return undefined
  }
  const select = (next: CodeSelection | undefined) => {
    setSelection(next)
    if (next && !(view().open ?? false)) save({ open: true })
  }

  const anchor = createMemo((): ReviewAnchor | undefined => {
    const s = session()
    const picked = selection()
    if (!s || !picked) return undefined
    const file = s.file(picked.path)
    const texts = s.textsOf(picked.path)
    const side = picked.side === "base" ? file?.base : file?.head
    const text = picked.side === "base" ? texts?.base : texts?.head
    if (!file || !side || text === null || text === undefined) return undefined
    const identity = s.comparison.identity
    return {
      source: sourceIdentity(s.comparison, file.path, side),
      baseRevision: identity.baseRevision,
      headRevision: identity.headRevision,
      snapshotID: identity.snapshotID,
      startLine: picked.startLine,
      endLine: picked.endLine,
      ...(picked.startChar !== undefined && picked.endChar !== undefined
        ? { startChar: picked.startChar, endChar: picked.endChar }
        : {}),
      excerpt: excerptOf(text, picked),
      createdAt: Math.floor(Date.now() / 1000),
    }
  })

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
  const discuss = async (intent: DiscussIntent) => {
    const s = session()
    if (!s) return
    await discussReviewSelection({
      host: reviewDiscussHost(ctx),
      anchor: anchor(),
      session: s,
      projectID: current()?.projectID,
      request: view().request,
      reference: reference(),
      title: title(),
      origin: ctx.id,
      server: props.session.server.id,
      architectSessionID: task.latest?.architectSessionID ?? null,
      intent,
      notify: setNotice,
    })
  }

  // A navigation (from Tasks, a link, a composer chip): show its file and lines once loaded.
  let navigationEpoch = 0
  createEffect(() => {
    const s = session()
    const h = handle()
    const target = view().target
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
    const epoch = ++navigationEpoch
    onCleanup(() => {
      if (navigationEpoch === epoch) navigationEpoch++
    })
    void applyReviewTarget({
      session: s,
      handle: h,
      target,
      isCurrent: () => navigationEpoch === epoch && session() === s && handle() === h,
      clearTarget: () => untrack(() => save({ target: null })),
      notify: setNotice,
      select,
    })
  })
  // Returning to a comparison restores the file the reader had at the top.
  let restored = ""
  createEffect(() => {
    const s = session()
    const h = handle()
    const top = untrack(() => view().topPath)
    if (!s || !h || !s.complete() || restored === s.comparison.identity.comparisonID) return
    restored = s.comparison.identity.comparisonID
    if (top && s.file(top) && !untrack(() => view().target))
      h.scrollTo({ type: "item", id: top, align: "start" })
  })
  let lastTop = ""
  const onRendered = (ids: string[]) => {
    session()?.near(ids)
    const h = handle()
    if (!h) return
    const top = ids.find((id) => (h.topOf(id) ?? -1) + 1 >= h.scrollTop()) ?? ids[0]
    if (top && top !== lastTop) {
      lastTop = top
      save({ topPath: top })
    }
  }

  // Next and previous change across files, from the row at the top of the view.
  const step = (direction: 1 | -1) => {
    const s = session()
    const h = handle()
    if (!s || !h) return
    const files = s.files()
    const start = Math.max(
      0,
      files.findIndex((file) => file.path === (lastTop || files[0]?.path)),
    )
    for (let offset = 0; offset < files.length; offset++) {
      const index = start + direction * offset
      const file = files[index]
      if (!file) break
      const state = s.view(file.path)
      if (state.phase !== "ready" || state.regions.length === 0) continue
      const region = direction === 1 ? state.regions[0]! : state.regions.at(-1)!
      if (offset === 0 && files.length > 1) continue
      h.scrollTo({
        type: "line",
        id: file.path,
        lineNumber: region.line,
        side: region.side,
        align: "start",
      })
      return
    }
  }
  const jumpTo = (path: string) => {
    const s = session()
    const h = handle()
    if (!s || !h) return
    void s.ensure(path)
    h.scrollTo({ type: "item", id: path, align: "start" })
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
  const sinceHeadOptions = () =>
    sinceHeadChoices({
      request: view().request,
      baselines: choices.baselines(),
      revisions: revisions(),
      attempts: attemptOptions(),
    })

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
  const setRequest = (next: ReviewRequest) => batch(() => save({ request: next, topPath: "" }))

  const fileHeader = (path: string) => {
    const s = session()
    if (!s) return <div />
    const file = () => s.file(path)
    const state = () => s.view(path)
    const name = () => splitPath(path)
    const status = () => effectiveReviewStatus(file()?.status, state().phase === "unavailable")
    return (
      <div class="lz-review-file-header" data-lz-review-header={path}>
        <span
          class="lz-review-status"
          data-status={status()}
          title={STATUS_GLYPH[status()].word}
          aria-label={STATUS_GLYPH[status()].word}
        >
          {STATUS_GLYPH[status()].glyph}
        </span>
        <span class="lz-review-file-name" title={path}>
          {name().name}
        </span>
        <span class="lz-review-file-folder">{name().folder}</span>
        <Switch>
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
              loadMoreAttempts={() => void choices.loadMoreAttempts()}
              loadMoreBaselines={() => void choices.loadMoreBaselines()}
              markReviewed={() => void markReviewed()}
            />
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
          <Show when={lineage.latest}>{(target) => <TargetLine target={target()} />}</Show>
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
            disabled={!anchor()}
            header={selectionHeader()}
            label="Resize selection details"
            actions={
              <Show when={anchor()}>
                <div class="lz-review-actions">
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
                    onClick={() => void discuss("fix")}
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
                        <div class="lz-review-code" onPointerUp={onPointerUp}>
                          <ReviewCodeView
                            class="lz-review-scroller"
                            label={`Code changes of ${reference() || "the task"}`}
                            items={s().items()}
                            fallback={s().fallback()}
                            mode={ctx.appearance.mode()}
                            mono={ctx.appearance.font("mono")}
                            split={split()}
                            wrap={view().wrap ?? false}
                            pool={highlightState().pool}
                            header={fileHeader}
                            onSelection={(range) => select(fromLineSelection(range))}
                            onRendered={onRendered}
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
                  <button
                    type="button"
                    class="lz-review-file-row"
                    title={file.path}
                    onClick={() => listProps.onPick(file.path)}
                  >
                    <span
                      class="lz-review-status"
                      data-status={file.status}
                      aria-label={STATUS_GLYPH[file.status].word}
                    >
                      {STATUS_GLYPH[file.status].glyph}
                    </span>
                    <span class="lz-review-file-name">{splitPath(file.path).name}</span>
                    <span class="lz-review-file-folder">{splitPath(file.path).folder}</span>
                    <Counts view={listProps.session.view(file.path)} />
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </div>
    )
  }
}

function TargetLine(props: { target: IntegrationTarget }) {
  return (
    <div class="lz-review-target" title="Where this task's work lands">
      <span class="lz-review-mono">{props.target.branch}</span>
      <Show when={props.target.pullRequest}>{(pull) => <span> · PR #{pull().number}</span>}</Show>
    </div>
  )
}

export type { CodeReviewComparison }
