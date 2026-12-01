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
import { sectionAnnotation, sectionAnnotationLabel } from "../sections/annotations.ts"
import type { SectionItem } from "./section-items.ts"

export type ReviewItem = CodeViewDiffItem<ReviewAnnotation> & { slices?: readonly SectionItem[] }

/** Height of a file header row, in px; Pierre reserves it for each file before it mounts. */
export const FILE_HEADER_HEIGHT = 32
/** Height of a collapsed unchanged region (the shadow CSS sets the same). */
export const SEPARATOR_HEIGHT = 22
/** Code row height, in px (`--diffs-line-height`). */
export const LINE_HEIGHT = 18
/** Pixels mounted beyond the viewport, so highlighting lands before rows show (Oaink metrics.ts). */
const OVERSCAN = 600

function control(label: string, action: () => void) {
  const button = document.createElement("button")
  button.type = "button"
  button.className = "lz-review-link"
  button.textContent = label
  button.addEventListener("click", action)
  return button
}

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
  sectionRead?(pin: string): boolean
  onSectionRead?(pin: string, read: boolean): void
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
  const projected = new Map<string, ReviewItem>()
  const cached = new Map<
    string,
    {
      source: ReviewItem
      item: ReviewItem
      read?: boolean
    }
  >()
  const slices = new Map<string, { path: string; slice: SectionItem }>()
  const expanded = new Map<string, boolean>()
  const fullFiles = new Set<string>()
  let projectionVersion = 0
  let restoringSelection = false
  const pathFor = (id: string) => slices.get(id)?.path ?? id
  const canonicalSelection = (selection: CodeViewLineSelection | null) =>
    selection ? { ...selection, id: pathFor(selection.id) } : null
  const renderedIDs = () => [
    ...new Set(view?.getRenderedItems().map(({ id }) => pathFor(id)) ?? []),
  ]
  const collapsed = (slice: SectionItem) =>
    expanded.get(slice.pin) ??
    Boolean(
      props.sectionRead?.(slice.pin) ||
      (slice.section.kind === "symbol" &&
        (slice.section.change === "format" ||
          (slice.section.change === "moved" && slice.section.identical))),
    )

  function project(
    source: ReviewItem,
    id: string,
    closed: boolean,
    make: () => ReviewItem,
    read?: boolean,
  ) {
    const prior = cached.get(id)
    if (prior?.source === source && prior.item.collapsed === closed && prior.read === read)
      return prior.item
    // Session-produced item versions are positive. The display-only versions
    // cannot alias one when a file gains or loses its section mode.
    const item = { ...make(), collapsed: closed, version: --projectionVersion }
    cached.set(id, { source, item, read })
    return item
  }

  function rebuild() {
    if (!view) return
    projected.clear()
    slices.clear()
    for (const file of currentItems.values()) {
      const showSections = file.slices?.length && !fullFiles.has(file.id)
      projected.set(
        file.id,
        file.slices?.length ? project(file, file.id, Boolean(showSections), () => file) : file,
      )
      if (showSections)
        for (const slice of file.slices!) {
          slices.set(slice.id, { path: file.id, slice })
          projected.set(
            slice.id,
            project(
              file,
              slice.id,
              collapsed(slice),
              () => ({
                type: "diff",
                id: slice.id,
                fileDiff: slice.fileDiff,
                annotations: file.annotations?.filter(({ metadata, lineNumber, side }) => {
                  const range = side === "deletions" ? slice.base : slice.head
                  return (
                    "finding" in metadata &&
                    range &&
                    range.start <= lineNumber &&
                    lineNumber <= range.end
                  )
                }),
              }),
              props.sectionRead?.(slice.pin),
            ),
          )
        }
    }
    for (const id of cached.keys()) if (!projected.has(id)) cached.delete(id)
    dropHeaders(new Set(projected.keys()))
    view.setItems([...projected.values()])
    view.render(true)
  }

  function sliceAt(path: string, side: string | undefined, start: number, end = start) {
    const file = currentItems.get(path)
    if (fullFiles.has(path)) return undefined
    let best: { slice: SectionItem; length: number } | undefined
    for (const candidate of file?.slices ?? []) {
      const range = side === "deletions" ? candidate.base : candidate.head
      if (!range || range.start > Math.min(start, end) || range.end < Math.max(start, end)) continue
      const length = range.end - range.start
      if (!best || length < best.length) best = { slice: candidate, length }
    }
    return best?.slice
  }

  function destination(path: string, side: string | undefined, start: number, end = start) {
    if (!currentItems.get(path)?.slices?.length || fullFiles.has(path)) return path
    const slice = sliceAt(path, side, start, end)
    if (!slice) {
      fullFiles.add(path)
      rebuild()
      return path
    }
    if (collapsed(slice)) {
      expanded.set(slice.pin, false)
      rebuild()
    }
    return slice.id
  }

  function navigateTo(target: CodeViewScrollTarget) {
    if (target.type === "line") {
      scrollTo({ ...target, id: destination(target.id, target.side, target.lineNumber) })
    } else if (target.type === "range") {
      const { start, end, side, endSide } = target.range
      const path = target.id
      if (endSide && endSide !== side && currentItems.get(path)?.slices?.length) {
        fullFiles.add(path)
        rebuild()
        scrollTo(target)
      } else scrollTo({ ...target, id: destination(path, side, start, end) })
    } else scrollTo(target)
  }

  function selectAt(selection: CodeViewLineSelection | null) {
    if (!selection) return view?.clearSelectedLines()
    const { start, end, side, endSide } = selection.range
    if (endSide && endSide !== side && currentItems.get(selection.id)?.slices?.length) {
      fullFiles.add(selection.id)
      rebuild()
      view?.setSelectedLines(selection)
    } else {
      view?.setSelectedLines({ ...selection, id: destination(selection.id, side, start, end) })
    }
  }

  function updateLayout(edit: (openSelection: CodeViewLineSelection | null) => void) {
    const line = host && view && visibleLine(host, view.getRenderedItems())
    const linePath = line && pathFor(line.itemID)
    const original = view?.getSelectedLines()
    const selection = canonicalSelection(original ?? null)
    const pending = pendingTarget
    const targetPath = pending && "id" in pending ? pathFor(pending.id) : undefined
    edit(original && openItem(original.id) ? selection : null)
    reconcileLayoutSelection(original, selection)
    if (pending) return restorePendingTarget(pending, targetPath)
    // Pierre preserves a still-visible item/line itself. Translate only when
    // the original row no longer exists in this projection.
    if (line && linePath && !openItem(line.itemID) && projected.has(linePath))
      restoreLine(line, linePath)
  }

  function replaceProjection(item: ReviewItem, selection: CodeViewLineSelection | null) {
    currentItems.set(item.id, item)
    if (selection?.id !== item.id || !item.slices?.length || fullFiles.has(item.id)) return
    const { start, end, side, endSide } = selection.range
    // Late sections may omit a source range the reader already selected. Keep
    // its full-file rows until the reader explicitly chooses section mode.
    if ((endSide && endSide !== side) || !sliceAt(item.id, side, start, end)) fullFiles.add(item.id)
  }

  function reconcileLayoutSelection(
    original: CodeViewLineSelection | null | undefined,
    canonical: CodeViewLineSelection | null,
  ) {
    // Pierre emits a deselection when a projected item disappears. The source
    // selection still exists when only its renderer item changed; don't drop
    // the panel's exact columns or reset a discussion draft during the swap.
    const previous = restoringSelection
    restoringSelection = Boolean(canonical && currentItems.has(canonical.id))
    try {
      rebuild()
      if (restoringSelection) restoreProjectedSelection(original, canonical)
    } finally {
      restoringSelection = previous
    }
  }

  function restorePendingTarget(target: CodeViewScrollTarget, path: string | undefined) {
    if (!("id" in target) || !path) return
    if (!projected.has(path)) {
      pendingTarget = undefined
      props.onNavigationSettled?.()
    } else if (!projected.has(target.id) || (target.type !== "item" && !openItem(target.id))) {
      navigateTo({ ...target, id: path })
    }
  }

  function restoreProjectedSelection(
    original: CodeViewLineSelection | null | undefined,
    canonical: CodeViewLineSelection | null,
  ) {
    if (!original || !canonical) return
    if (!projected.has(original.id)) selectAt(canonical)
    else if (original.id === canonical.id && !openItem(original.id)) {
      const { start, end, side, endSide } = canonical.range
      const slice = (!endSide || endSide === side) && sliceAt(canonical.id, side, start, end)
      if (slice) view?.setSelectedLines({ ...canonical, id: slice.id })
    }
  }

  function openItem(id: string) {
    const item = projected.get(id)
    return item && !item.collapsed
  }

  function restoreLine(line: VisibleLine, path: string) {
    // An internal layout change isn't a source jump. Don't expand another
    // section or silently switch to full-file mode to restore an omitted row.
    const nextID =
      line.itemID !== path && projected.has(line.itemID)
        ? line.itemID
        : openItem(path)
          ? path
          : sliceAt(path, line.side, line.line)?.id
    if (!nextID || !openItem(nextID)) {
      view?.scrollTo({
        type: "item",
        id: projected.has(line.itemID) ? line.itemID : path,
        align: "start",
      })
      return
    }
    view?.scrollTo({
      type: "line",
      id: nextID,
      lineNumber: line.line,
      side: line.side,
      align: "start",
      offset: line.offset - FILE_HEADER_HEIGHT,
    })
  }

  function sectionHeader(id: string) {
    const entry = slices.get(id)
    if (!entry) return fileHeader(id)
    const { slice, path } = entry
    const fact = slice.section
    const title = fact.kind === "symbol" ? `${fact.change} · ${fact.name}` : "Outside declarations"
    const header = document.createElement("div")
    header.className = "lz-review-file-header"
    header.setAttribute("role", "group")
    header.setAttribute("aria-label", title)
    const closed = collapsed(slice)
    const toggle = control(title, () => updateLayout(() => expanded.set(slice.pin, !closed)))
    toggle.setAttribute("aria-expanded", String(!closed))
    header.append(toggle)
    if (props.onSectionRead) header.append(readButton(slice))
    for (const side of ["base", "head"] as const) {
      const annotation = sectionAnnotation(fact, path, side)
      if (!annotation) continue
      const button = control(side === "base" ? "Before" : "After", () =>
        props.onSectionSelect?.(annotation),
      )
      button.title = sectionAnnotationLabel(annotation)
      header.append(button)
    }
    return header
  }

  function fileHeader(id: string) {
    const element = headerFor(id)
    element.querySelector("[data-lz-full-file]")?.remove()
    if (currentItems.get(id)?.slices?.length) {
      const full = fullFiles.has(id)
      const button = control(full ? "Show sections" : "Show full file", () =>
        updateLayout(() => {
          if (full) fullFiles.delete(id)
          else fullFiles.add(id)
        }),
      )
      button.dataset.lzFullFile = "true"
      ;(element.querySelector(".lz-review-file-header") ?? element).append(button)
    }
    return element
  }

  function readButton(slice: SectionItem) {
    const read = props.sectionRead?.(slice.pin) ?? false
    const mark = control(read ? "Mark unread" : "Mark read", () =>
      updateLayout(() => {
        props.onSectionRead?.(slice.pin, !read)
        expanded.set(slice.pin, !read)
      }),
    )
    mark.setAttribute("aria-pressed", String(read))
    return mark
  }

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
      const path = pathFor(rendered.id)
      rendered.element.setAttribute("data-lz-review-source-path", path)
      const fallback = props.fallback.has(path)
      if (rendered.element.hasAttribute(FALLBACK_ATTRIBUTE) !== fallback)
        rendered.element.toggleAttribute(FALLBACK_ATTRIBUTE, fallback)
      const item = projected.get(rendered.id)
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
    renderCustomHeader: (_fileDiff, context) => sectionHeader(context.item.id),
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
    onSelectedLinesChange: (selection) => {
      if (!restoringSelection) props.onSelection(canonicalSelection(selection))
    },
    onPostRender: () => {
      markFallback()
      nameHunkControls()
      props.onRendered(renderedIDs())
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
    rebuild()
    off = view.subscribeToScroll((top) => props.onScroll?.(top))
    props.ref({
      scrollTo: navigateTo,
      updateItem: (item) => {
        if (!view) return
        const prior = currentItems.get(item.id)
        if (prior?.slices && prior.slices === item.slices) {
          // Only annotations changed; Pierre can keep its exact item/line anchor.
          currentItems.set(item.id, item)
          rebuild()
          return
        }
        if (prior?.slices?.length || item.slices?.length) {
          updateLayout((selection) => replaceProjection(item, selection))
          return
        }
        currentItems.set(item.id, item)
        projected.set(item.id, item)
        view.updateItem(item)
        // An item on screen draws now, so a reader's scroll before the next frame is not undone.
        if (view.getRenderedItems().some((rendered) => rendered.id === item.id)) view.render(true)
      },
      select: selectAt,
      selection: () => canonicalSelection(view?.getSelectedLines() ?? null),
      renderedIDs,
      container: () => view?.getContainerElement() ?? host,
      topOf: (id) => view?.getTopForItem(id),
      scrollTop: () => view?.getScrollTop() ?? 0,
      visibleLine: () => {
        const line = host && view && visibleLine(host, view.getRenderedItems())
        return line ? { ...line, itemID: pathFor(line.itemID) } : undefined
      },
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
        updateLayout(() => {
          const prior = new Map(currentItems)
          currentItems.clear()
          for (const item of items) currentItems.set(item.id, prior.get(item.id) ?? item)
        })
      },
      { defer: true },
    ),
  )
  createEffect(
    on(
      () => props.headerKey,
      (key, previous) => {
        if (!view || key === previous) return
        expanded.clear()
        fullFiles.clear()
        cached.clear()
        pendingTarget = undefined
        currentItems.clear()
        for (const item of untrack(() => props.snapshot?.() ?? props.items))
          currentItems.set(item.id, item)
        // `options()` builds fresh callbacks, so Pierre sees changed options and redraws every
        // mounted file, which asks `headerFor` again; a plain render skips unchanged files and
        // would leave a disposed root mounted.
        view.setOptions(options())
        rebuild()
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
        rebuild()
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
        else restoreAnchor(anchor, [...projected.values()])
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
        // Pierre captures and restores its own line anchor in setOptions.
        // Forcing another scroll clears that anchor and can target a recycled
        // row while the split/wrap layout is being measured.
        view.setOptions(options())
        view.render(true)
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
