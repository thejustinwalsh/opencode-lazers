// A small Solid adapter over the Pierre fork's imperative `CodeView`: one virtualized scroll
// container for every file. Pierre owns rows, highlighting, windowing and line selection; Solid
// renders only each file's header into the element Pierre asks for.
import { CodeView } from "@pierre/diffs"
import type {
  CodeViewDiffItem,
  CodeViewLineSelection,
  CodeViewOptions,
  CodeViewScrollTarget,
} from "@pierre/diffs"
import type { WorkerPoolManager } from "@pierre/diffs/worker"
import { createEffect, createRoot, on, onCleanup, onMount, untrack } from "solid-js"
import type { JSX } from "solid-js"
import { captureReadingAnchor, restoreReadingAnchor } from "../reading/anchor.ts"
import type { ReadingAnchor, ReadingViewport } from "../reading/anchor.ts"
import { visibleLine, type VisibleLine } from "../reading/visible-line.ts"
import { FALLBACK_ATTRIBUTE, HOST_SYNTAX_THEME, bridgeStyle, reviewShadowCSS } from "./theme.ts"
import type { ReviewSectionAnnotation } from "../sections/annotations.ts"
import type { ReviewAnnotation } from "../findings/annotations.ts"
import type { ReviewFinding } from "../../findings/contract.ts"
import { findingAnnotationButton } from "../findings/annotation-button.ts"
import { sectionAnnotationLabel } from "../sections/annotations.ts"

export type ReviewItem = CodeViewDiffItem<ReviewAnnotation>

/** Height of a file header row, in px; Pierre reserves it for each file before it mounts. */
export const FILE_HEADER_HEIGHT = 32
/** Height of a collapsed unchanged region (the shadow CSS sets the same). */
export const SEPARATOR_HEIGHT = 22
/** Code row height, in px (`--diffs-line-height`). */
export const LINE_HEIGHT = 18
/** Pixels mounted beyond the viewport, so highlighting lands before rows show (Oaink metrics.ts). */
const OVERSCAN = 600

export interface ReviewCodeViewHandle {
  scrollTo(target: CodeViewScrollTarget): void
  /** Replaces one file; `hold` keeps the row at the top of the view where it is. */
  updateItem(item: ReviewItem): void
  select(selection: CodeViewLineSelection | null): void
  selection(): CodeViewLineSelection | null
  /** Ids of the files mounted now, viewport and overscan. */
  renderedIDs(): string[]
  /** The scroll element; the code's shadow roots are under it. */
  container(): HTMLElement | undefined
  topOf(id: string): number | undefined
  scrollTop(): number
  visibleLine(): VisibleLine | undefined
  navigationPending(): boolean
}

export function ReviewCodeView(props: {
  items: readonly ReviewItem[]
  snapshot?(): readonly ReviewItem[]
  /** Changes when the displayed comparison changes while file ids stay the same. */
  headerKey?: unknown
  mode: "light" | "dark"
  mono: string
  split: boolean
  wrap: boolean
  pool: WorkerPoolManager | undefined
  /** Files drawn as a line diff, not a structural comparison: they keep the theme's colors. */
  fallback: ReadonlySet<string>
  header(id: string): JSX.Element
  onSelection(selection: CodeViewLineSelection | null): void
  onSectionSelect?(section: ReviewSectionAnnotation): void
  onFindingSelect?(finding: ReviewFinding): void
  /** After Pierre drew: which files are mounted now. */
  onRendered(ids: string[]): void
  onScroll?(scrollTop: number): void
  onUserInput?(): void
  onNavigationSettled?(): void
  ref(handle: ReviewCodeViewHandle | undefined): void
  class?: string
  label: string
}): JSX.Element {
  let host: HTMLDivElement | undefined
  let view: CodeView<ReviewAnnotation, undefined> | undefined
  let off = () => {}
  let pendingTarget: CodeViewScrollTarget | undefined
  let targetFrame = 0
  const scrollTo = (target: CodeViewScrollTarget) => {
    pendingTarget = target
    view?.scrollTo(target)
    cancelAnimationFrame(targetFrame)
    let lastTop = Number.NaN
    let stableFrames = 0
    const settle = () => {
      if (pendingTarget !== target || !view) return
      const top = view.getScrollTop()
      const mounted =
        target.type === "position" || view.getRenderedItems().some((item) => item.id === target.id)
      stableFrames = mounted && Math.abs(top - lastTop) < 0.5 ? stableFrames + 1 : 0
      lastTop = top
      if (stableFrames >= 3) {
        pendingTarget = undefined
        props.onNavigationSettled?.()
      } else targetFrame = requestAnimationFrame(settle)
    }
    targetFrame = requestAnimationFrame(settle)
  }
  const headers = new Map<string, { element: HTMLElement; dispose(): void; key: unknown }>()
  const currentItems = new Map<string, ReviewItem>()

  const headerFor = (id: string) => {
    let entry = headers.get(id)
    const key = props.headerKey
    if (entry && entry.key !== key) {
      entry.dispose()
      headers.delete(id)
      entry = undefined
    }
    if (!entry) {
      entry = createRoot((dispose) => {
        const element = document.createElement("div")
        element.className = "lz-review-file-header-slot"
        const content = untrack(() => props.header(id))
        if (content instanceof Node) element.append(content)
        else if (Array.isArray(content))
          element.append(...content.filter((node): node is Node => node instanceof Node))
        return { element, dispose, key }
      })
      headers.set(id, entry)
    }
    return entry.element
  }
  const dropHeaders = (keep: ReadonlySet<string>) => {
    for (const [id, entry] of headers)
      if (!keep.has(id)) {
        entry.dispose()
        headers.delete(id)
      }
  }
  /** Marks mounted file hosts whose rows are a line diff, so the shadow CSS keeps theme colors. */
  const markFallback = () => {
    for (const rendered of view?.getRenderedItems() ?? []) {
      const fallback = props.fallback.has(rendered.id)
      if (rendered.element.hasAttribute(FALLBACK_ATTRIBUTE) !== fallback)
        rendered.element.toggleAttribute(FALLBACK_ATTRIBUTE, fallback)
      const item = currentItems.get(rendered.id)
      rendered.element.toggleAttribute(
        "data-lz-review-placeholder",
        String(item?.fileDiff.cacheKey ?? "").startsWith("lz-review-placeholder:"),
      )
    }
  }
  const readingViewport = (): ReadingViewport | undefined => {
    if (!view) return undefined
    return {
      renderedIDs: () => view?.getRenderedItems().map((item) => item.id) ?? [],
      topOf: (id) => view?.getTopForItem(id),
      scrollTop: () => view?.getScrollTop() ?? 0,
      selection: () => view?.getSelectedLines() ?? null,
      scrollTo,
      select: (selection) =>
        selection ? view?.setSelectedLines(selection) : view?.clearSelectedLines(),
    }
  }
  const captureAnchor = () => {
    const viewport = readingViewport()
    return viewport ? captureReadingAnchor(viewport) : undefined
  }
  const restoreAnchor = (anchor: ReadingAnchor | undefined, items: readonly ReviewItem[]) => {
    const viewport = readingViewport()
    if (anchor && viewport)
      restoreReadingAnchor(viewport, anchor, new Set(items.map((item) => item.id)))
  }
  const nameHunkControls = () => {
    const visit = (root: ParentNode) => {
      for (const element of root.querySelectorAll<HTMLElement>("[data-expand-button]")) {
        const label =
          element.hasAttribute("data-expand-both") || element.hasAttribute("data-expand-all-button")
            ? "Expand all unchanged lines"
            : element.hasAttribute("data-expand-up")
              ? "Expand unchanged lines above"
              : "Expand unchanged lines below"
        element.setAttribute("aria-label", label)
        element.title = label
        element.tabIndex = 0
        if (element.dataset.lzReviewNamed === "true") continue
        element.dataset.lzReviewNamed = "true"
        element.addEventListener("keydown", (event) => {
          if (event.key !== "Enter" && event.key !== " ") return
          event.preventDefault()
          element.click()
        })
      }
      for (const element of root.querySelectorAll<HTMLElement>("*"))
        if (element.shadowRoot) visit(element.shadowRoot)
    }
    if (host) visit(host)
    for (const item of view?.getRenderedItems() ?? [])
      if (item.element.shadowRoot) visit(item.element.shadowRoot)
  }

  const options = (): CodeViewOptions<ReviewAnnotation, undefined> => ({
    theme: { dark: HOST_SYNTAX_THEME, light: HOST_SYNTAX_THEME },
    themeType: props.mode,
    preferredHighlighter: "shiki-js",
    diffStyle: props.split ? "split" : "unified",
    // The gutter bar and the pane say which side; no +/- signs.
    diffIndicators: "none",
    // Token marks come from Difftastic; Pierre's own word diff never runs.
    lineDiffType: "none",
    hunkSeparators: "line-info",
    expansionLineCount: 20,
    overflow: props.wrap ? "wrap" : "scroll",
    stickyHeaders: true,
    overscrollSize: OVERSCAN,
    enableLineSelection: true,
    lineHoverHighlight: "both",
    unsafeCSS: reviewShadowCSS(props.mode),
    renderCustomHeader: (_fileDiff, context) => headerFor(context.item.id),
    renderAnnotation: (annotation) => {
      const element = document.createElement("div")
      element.className = "lz-review-section-annotation"
      const metadata = annotation.metadata
      if ("finding" in metadata) {
        const { finding } = metadata
        element.append(findingAnnotationButton(finding, () => props.onFindingSelect?.(finding)))
        return element
      }
      const button = document.createElement("button")
      button.type = "button"
      button.className = "lz-review-section-button"
      button.textContent =
        metadata.sectionKind === "symbol"
          ? `${metadata.change} · ${metadata.name}`
          : `Outside declarations · +${metadata.additions} −${metadata.deletions}`
      button.setAttribute("aria-label", `Go to ${sectionAnnotationLabel(metadata)}`)
      button.title = `${sectionAnnotationLabel(metadata)}${
        metadata.side === "base"
          ? ` · after: ${metadata.headPath ?? "removed"}`
          : ` · before: ${metadata.basePath ?? "added"}`
      }`
      button.addEventListener("click", () => props.onSectionSelect?.(metadata))
      element.append(button)
      const otherSide = metadata.side === "base" ? "head" : "base"
      const otherPath = otherSide === "base" ? metadata.basePath : metadata.headPath
      const otherRange = otherSide === "base" ? metadata.baseRange : metadata.headRange
      if (otherPath && otherRange) {
        const other: ReviewSectionAnnotation = {
          ...metadata,
          side: otherSide,
          sourcePath: otherPath,
          range: otherRange,
        }
        const link = document.createElement("button")
        link.type = "button"
        link.className = "lz-review-section-button"
        link.textContent = otherSide === "base" ? "Before" : "After"
        link.setAttribute("aria-label", `Go to ${sectionAnnotationLabel(other)}`)
        link.title = `${otherPath}:${otherRange.startLine}`
        link.addEventListener("click", () => props.onSectionSelect?.(other))
        element.append(link)
      }
      return element
    },
    onSelectedLinesChange: (selection) => props.onSelection(selection),
    onPostRender: () => {
      markFallback()
      nameHunkControls()
      props.onRendered(view?.getRenderedItems().map((item) => item.id) ?? [])
    },
    layout: { paddingTop: 0, paddingBottom: 0, gap: 0 },
    itemMetrics: {
      lineHeight: LINE_HEIGHT,
      diffHeaderHeight: FILE_HEADER_HEIGHT,
      hunkSeparatorHeight: SEPARATOR_HEIGHT,
      spacing: 0,
    },
  })

  onMount(() => {
    if (!host) return
    view = new CodeView<ReviewAnnotation, undefined>(options(), props.pool)
    view.setup(host)
    const initialItems = untrack(() => props.snapshot?.() ?? props.items)
    for (const item of initialItems) currentItems.set(item.id, item)
    view.setItems(initialItems)
    view.render(true)
    off = view.subscribeToScroll((top) => props.onScroll?.(top))
    props.ref({
      scrollTo,
      updateItem: (item) => {
        if (!view) return
        currentItems.set(item.id, item)
        view.updateItem(item)
        // An item on screen draws now, so a reader's scroll before the next frame is not undone.
        if (view.getRenderedItems().some((rendered) => rendered.id === item.id)) view.render(true)
      },
      select: (selection) =>
        selection ? view?.setSelectedLines(selection) : view?.clearSelectedLines(),
      selection: () => view?.getSelectedLines() ?? null,
      renderedIDs: () => view?.getRenderedItems().map((item) => item.id) ?? [],
      container: () => view?.getContainerElement() ?? host,
      topOf: (id) => view?.getTopForItem(id),
      scrollTop: () => view?.getScrollTop() ?? 0,
      visibleLine: () => (host && view ? visibleLine(host, view.getRenderedItems()) : undefined),
      navigationPending: () => pendingTarget !== undefined,
    })
    onCleanup(() => {
      off()
      cancelAnimationFrame(targetFrame)
      off = () => {}
      props.ref(undefined)
      view?.cleanUp()
      view = undefined
      dropHeaders(new Set())
    })
  })

  // A new list (another comparison, a file added): reconcile by id, keep mounted headers that stay.
  createEffect(
    on(
      () => props.items,
      (items) => {
        if (!view) return
        const anchor = captureAnchor()
        currentItems.clear()
        for (const item of items) currentItems.set(item.id, item)
        dropHeaders(new Set(items.map((item) => item.id)))
        view.setItems(items)
        view.render(true)
        if (!pendingTarget) restoreAnchor(anchor, items)
      },
      { defer: true },
    ),
  )
  createEffect(
    on(
      () => props.headerKey,
      (key, previous) => {
        if (!view || key === previous) return
        // `options()` builds fresh callbacks, so Pierre sees changed options and redraws every
        // mounted file, which asks `headerFor` again; a plain render skips unchanged files and
        // would leave a disposed root mounted.
        view.setOptions(options())
        view.render(true)
        for (const [id, entry] of headers)
          if (entry.key !== key) {
            entry.dispose()
            headers.delete(id)
          }
      },
      { defer: true },
    ),
  )
  createEffect(
    on(
      () => props.pool,
      (pool, previous) => {
        if (!view || !host || pool === previous) return
        const anchor = captureAnchor()
        const line = host && visibleLine(host, view.getRenderedItems())
        const pending = pendingTarget
        off()
        view.cleanUp()
        view = new CodeView<ReviewAnnotation, undefined>(options(), pool)
        view.setup(host)
        view.setItems(untrack(() => props.items.map((item) => currentItems.get(item.id) ?? item)))
        view.render(true)
        off = view.subscribeToScroll((top) => props.onScroll?.(top))
        if (anchor?.selection) view.setSelectedLines(anchor.selection)
        if (pending) scrollTo(pending)
        else if (line)
          scrollTo({
            type: "line",
            id: line.itemID,
            lineNumber: line.line,
            side: line.side,
            align: "start",
            offset: line.offset - FILE_HEADER_HEIGHT,
          })
        else
          restoreAnchor(
            anchor,
            untrack(() => props.items),
          )
      },
      { defer: true },
    ),
  )
  // Mode, layout or wrap: new options; Pierre redraws mounted files in place.
  createEffect(
    on(
      () => [props.mode, props.split, props.wrap] as const,
      () => {
        if (!view) return
        const anchor = captureAnchor()
        const line = host && visibleLine(host, view.getRenderedItems())
        view.setOptions(options())
        view.render(true)
        if (pendingTarget) return
        if (line)
          scrollTo({
            type: "line",
            id: line.itemID,
            lineNumber: line.line,
            side: line.side,
            align: "start",
            offset: line.offset - FILE_HEADER_HEIGHT,
          })
        else
          restoreAnchor(
            anchor,
            untrack(() => props.items),
          )
      },
      { defer: true },
    ),
  )
  createEffect(on(() => props.fallback, markFallback, { defer: true }))

  return (
    <div
      ref={(element) => (host = element)}
      class={props.class}
      role="region"
      aria-label={props.label}
      tabIndex={0}
      onWheel={() => {
        pendingTarget = undefined
        props.onUserInput?.()
      }}
      onPointerDown={() => {
        pendingTarget = undefined
        props.onUserInput?.()
      }}
      onKeyDown={(event) => {
        if (
          ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)
        ) {
          pendingTarget = undefined
          props.onUserInput?.()
        }
      }}
      style={bridgeStyle(props.mode, props.mono)}
    />
  )
}
