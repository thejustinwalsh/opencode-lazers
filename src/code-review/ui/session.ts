import type { FileDiffMetadata } from "@pierre/diffs"
import { batch, createSignal, getOwner, onCleanup } from "solid-js"
import type { Accessor } from "solid-js"
import type { CodeReviewComparison, CodeReviewSide, CodeReviewSourceIdentity } from "../contract.ts"
import {
  headSides,
  joinFiles,
  readable,
  sourceIdentity,
  unchangedReviewFile,
} from "./model/files.ts"
import type { FileRow, ReviewFile } from "./model/files.ts"
import { readSourceText } from "./model/source-text.ts"
import type { SourceText } from "./model/source-text.ts"
import { mapBounded } from "./loading/bounded.ts"
import { waitUntilSettled } from "./loading/wait-until-settled.ts"
import { updateReadingNeighborhood } from "./reading/neighborhood.ts"
import { orderReviewFiles } from "./reading/importance.ts"
import { matchingStructuralAnalysis } from "./reading/analysis.ts"
import {
  CONTEXT_LINES,
  lineCounts,
  pierreRegions,
  toContextDiff,
  toLineDiff,
  toPierreDiff,
} from "./renderer/structural.ts"
import type { ChangedRegion, FileTexts } from "./renderer/structural.ts"
import type { ReviewItem } from "./renderer/code-view.tsx"
import type { FileAnalysis, ReviewTransport } from "./transport.ts"
import { loadFileSections, type LoadedSections } from "./sections/loading.ts"
import { sectionAnnotations } from "./sections/annotations.ts"
import { sectionItems } from "./renderer/section-items.ts"
import type { StructuralDiff } from "../structural/contract.ts"
import { findingAnnotations } from "./findings/annotations.ts"
import type { ReviewFinding } from "../findings/contract.ts"

export type FileView =
  | { phase: "waiting" }
  | { phase: "loading" }
  /** Drawn. `engine` says whether rows are Difftastic's structural comparison or a line diff. */
  | {
      phase: "ready"
      engine: "structural" | "line"
      added: number
      removed: number
      regions: ChangedRegion[]
      sectionState: "ready" | "fallback" | "unavailable" | "loading"
      degraded?: string
    }
  /** Binary, symlink, submodule or withheld content: listed, not drawn. */
  | { phase: "opaque" }
  /** An exact pinned inventory/source lookup failed; no absence or replacement is inferred. */
  | { phase: "unavailable"; reason: string }
  | { phase: "failed"; error: string }

/** Rows a file reserves before its text loads: its hunks plus their context, or one region. */
export function estimatedRows(file: ReviewFile): number {
  if (!readable(file)) return 0
  const changed = file.hunks.reduce(
    (sum, hunk) =>
      sum +
      Math.max(
        hunk.baseStart === 0 ? 0 : hunk.baseEnd - hunk.baseStart + 1,
        hunk.headStart === 0 ? 0 : hunk.headEnd - hunk.headStart + 1,
      ),
    0,
  )
  return Math.max(changed, 1) + 2 * CONTEXT_LINES * Math.max(file.hunks.length, 1)
}

const PLACEHOLDER_HIDDEN = 2

/**
 * Stand-in metadata for a file whose text is not loaded: `rows` blank rows between two collapsed
 * regions, so loading it does not move the files after it (Oaink `placeholderDiff`).
 */
export function placeholderDiff(path: string, rows: number): FileDiffMetadata {
  const total = rows + 2 * PLACEHOLDER_HIDDEN
  const lines = Array.from({ length: total }, () => "\n")
  return {
    name: path,
    type: "change",
    lang: "text",
    isPartial: false,
    cacheKey: `lz-review-placeholder:${rows}`,
    deletionLines: lines,
    additionLines: lines,
    splitLineCount: total,
    unifiedLineCount: total,
    hunks:
      rows === 0
        ? []
        : [
            {
              collapsedBefore: PLACEHOLDER_HIDDEN,
              additionStart: PLACEHOLDER_HIDDEN + 1,
              additionCount: rows,
              additionLines: 0,
              additionLineIndex: PLACEHOLDER_HIDDEN,
              deletionStart: PLACEHOLDER_HIDDEN + 1,
              deletionCount: rows,
              deletionLines: 0,
              deletionLineIndex: PLACEHOLDER_HIDDEN,
              hunkContent: [
                {
                  type: "context",
                  lines: rows,
                  additionLineIndex: PLACEHOLDER_HIDDEN,
                  deletionLineIndex: PLACEHOLDER_HIDDEN,
                },
              ],
              splitLineStart: PLACEHOLDER_HIDDEN,
              splitLineCount: rows,
              unifiedLineStart: PLACEHOLDER_HIDDEN,
              unifiedLineCount: rows,
              noEOFCRAdditions: false,
              noEOFCRDeletions: false,
            },
          ],
  } as FileDiffMetadata
}

/**
 * One comparison's files as the reader moves through them. It pages the inventory, reads each
 * file's two pinned sources only when it nears the viewport, and builds its rows from Difftastic's
 * analysis when the transport supplies one, else from a line diff. Everything it starts aborts with
 * it; a result for another comparison is dropped.
 */
export class ReviewSession {
  readonly comparison: CodeReviewComparison
  readonly files: Accessor<readonly ReviewFile[]>
  readonly complete: Accessor<boolean>
  readonly error: Accessor<string | undefined>
  readonly items: Accessor<readonly ReviewItem[]>
  readonly fallback: Accessor<ReadonlySet<string>>
  private readonly setFiles: (files: readonly ReviewFile[]) => void
  private readonly setComplete: (value: boolean) => void
  private readonly setError: (value: string | undefined) => void
  private readonly setItems: (items: readonly ReviewItem[]) => void
  private readonly setFallback: (value: ReadonlySet<string>) => void
  private readonly views = new Map<string, ReturnType<typeof createSignal<FileView>>>()
  private readonly texts = new Map<string, FileTexts>()
  private readonly loads = new Map<string, AbortController>()
  private readonly pendingLoads = new Map<string, Promise<unknown>>()
  private readonly sourceLoads = new Map<string, { promise: Promise<void>; resolve(): void }>()
  private readonly explicitOwners = new Map<string, number>()
  private readonly controller = new AbortController()
  private readonly releaseParent: () => void
  private versions = new Map<string, number>()
  private visibleIDs: readonly string[] = []
  private inventoryStarted = false
  private readonly inventorySettled: Promise<void>
  private resolveInventorySettled!: () => void
  /** Called with a rebuilt item so the view can update one file in place. */
  onItem: ((item: ReviewItem) => void) | undefined

  constructor(
    private readonly transport: ReviewTransport,
    comparison: CodeReviewComparison,
    signal: AbortSignal,
  ) {
    this.comparison = comparison
    this.inventorySettled = new Promise((resolve) => {
      this.resolveInventorySettled = resolve
    })
    ;[this.files, this.setFiles] = createSignal<readonly ReviewFile[]>([])
    ;[this.complete, this.setComplete] = createSignal(false)
    ;[this.error, this.setError] = createSignal<string | undefined>()
    ;[this.items, this.setItems] = createSignal<readonly ReviewItem[]>([])
    ;[this.fallback, this.setFallback] = createSignal<ReadonlySet<string>>(new Set())
    // The parent's lifetime may exceed this comparison's. It does not own a closed reader.
    const weak = new WeakRef(this)
    const abort = () => weak.deref()?.dispose()
    this.releaseParent = () => signal.removeEventListener("abort", abort)
    if (getOwner()) onCleanup(abort)
    if (signal.aborted) this.dispose()
    else signal.addEventListener("abort", abort, { once: true })
  }

  get signal() {
    return this.controller.signal
  }

  dispose() {
    if (this.signal.aborted) return
    this.releaseParent()
    this.controller.abort()
    this.resolveInventorySettled()
    for (const load of this.loads.values()) load.abort()
    this.loads.clear()
    this.pendingLoads.clear()
    for (const source of this.sourceLoads.values()) source.resolve()
    this.sourceLoads.clear()
    this.onItem = undefined
    this.visibleIDs = []
    this.texts.clear()
    this.built.clear()
    this.versions.clear()
    this.views.clear()
    batch(() => {
      this.setFiles([])
      this.setItems([])
      this.setFallback(new Set())
      this.setComplete(false)
      this.setError(undefined)
    })
  }

  view(path: string): FileView {
    if (this.signal.aborted) return { phase: "waiting" }
    return this.viewSignal(path)[0]()
  }

  private viewSignal(path: string) {
    let entry = this.views.get(path)
    if (!entry) {
      entry = createSignal<FileView>({ phase: "waiting" })
      this.views.set(path, entry)
    }
    return entry
  }

  file(path: string) {
    return this.files().find((file) => file.path === path)
  }

  /** Both texts of a loaded file, for quoting a selection. */
  textsOf(path: string) {
    return this.texts.get(path)
  }

  /**
   * Pages the inventory: the base side and each displayed head layer, changed rows only. A Live
   * comparison also needs base rows of paths that changed only in a later layer, read from the
   * whole base inventory and kept only for those paths.
   */
  async load() {
    if (this.signal.aborted) return
    this.inventoryStarted = true
    const signal = this.controller.signal
    const loadController = new AbortController()
    const readSignal = AbortSignal.any([signal, loadController.signal])
    const comparisonID = this.comparison.identity.comparisonID
    const base = new Map<string, FileRow>()
    const heads = new Map<CodeReviewSide, Map<string, FileRow>>()
    const unavailableBase = new Set<string>()
    const publish = () => {
      readSignal.throwIfAborted()
      const files = orderReviewFiles(joinFiles(this.comparison, base, heads, unavailableBase))
      batch(() => {
        this.setFiles(files)
        this.setItems(files.map((file) => this.placeholderItem(file)))
      })
    }
    try {
      const page = (target: Map<string, FileRow>, side: CodeReviewSide) => (rows: FileRow[]) => {
        readSignal.throwIfAborted()
        for (const row of rows) {
          if (
            row.comparison_id !== comparisonID ||
            row.side !== side ||
            typeof row.path !== "string" ||
            row.path.length === 0
          )
            throw new Error("The file inventory returned a row outside the selected comparison.")
          target.set(row.path, row)
        }
        publish()
      }
      const layers = headSides(this.comparison)
      await Promise.all(
        layers.map((side) => {
          const rows = new Map<string, FileRow>()
          heads.set(side, rows)
          return this.transport.files(
            { comparisonID, side, changedOnly: true },
            page(rows, side),
            readSignal,
          )
        }),
      )
      if (this.comparison.identity.mode === "live") {
        const wanted = new Set([...heads.values()].flatMap((rows) => [...rows.keys()]))
        await mapBounded([...wanted], 4, readSignal, async (path, _index, readSignal) => {
          let result: Awaited<ReturnType<ReviewTransport["fileAt"]>>
          try {
            result = await this.transport.fileAt({ comparisonID, side: "base", path }, readSignal)
          } catch {
            readSignal.throwIfAborted()
            unavailableBase.add(path)
            publish()
            return
          }
          readSignal.throwIfAborted()
          if (result.status === "unavailable") unavailableBase.add(path)
          else {
            base.set(path, result.row)
            unavailableBase.delete(path)
          }
          publish()
        })
      } else
        await this.transport.files(
          { comparisonID, side: "base", changedOnly: true },
          page(base, "base"),
          readSignal,
        )
      readSignal.throwIfAborted()
      publish()
      this.setComplete(true)
      this.resolveInventorySettled()
      this.near(this.visibleIDs)
    } catch (error) {
      loadController.abort(error)
      this.resolveInventorySettled()
      if (!signal.aborted) this.setError(error instanceof Error ? error.message : String(error))
    }
  }

  private nextVersion(path: string) {
    const version = (this.versions.get(path) ?? 0) + 1
    this.versions.set(path, version)
    return version
  }

  private placeholderItem(file: ReviewFile): ReviewItem {
    const version = this.versions.get(file.path)
    const existing = version === undefined ? undefined : this.built.get(file.path)
    if (existing) return existing
    this.versions.set(file.path, version ?? 0)
    return {
      id: file.path,
      type: "diff",
      fileDiff: placeholderDiff(file.path, estimatedRows(file)),
      version: version ?? 0,
    }
  }

  private readonly built = new Map<string, ReviewItem>()
  private findingsByPath = new Map<string, ReviewFinding[]>()

  async revealFindingSource(source: CodeReviewSourceIdentity, navigation: AbortSignal) {
    const { comparisonID, path, side, revision } = source
    const identity = this.comparison.identity
    const signal = AbortSignal.any([this.signal, navigation])
    if (
      identity.comparisonID !== comparisonID ||
      identity.projectID !== source.projectID ||
      (side !== "base" && side !== "head") ||
      !(await this.inventoryReady(signal))
    )
      return false
    const current = this.file(path)
    if (current) return current[side]?.revision === revision
    if (identity.mode === "live") return false
    const [base, head] = await Promise.all([
      this.transport.fileAt({ comparisonID, side: "base", path }, signal),
      this.transport.fileAt({ comparisonID, side: "head", path }, signal),
    ])
    signal.throwIfAborted()
    if (
      base.status !== "present" ||
      head.status !== "present" ||
      base.row.status !== "unchanged" ||
      head.row.status !== "unchanged" ||
      (side === "base" ? base.row : head.row).object_id !== revision
    )
      return false
    const file = unchangedReviewFile(this.comparison, path, base.row, head.row)
    if (!file) return false
    if (!this.file(path))
      batch(() => {
        this.setFiles([...this.files(), file])
        this.setItems([...this.items(), this.placeholderItem(file)])
      })
    return true
  }

  setFindings(findings: readonly ReviewFinding[]) {
    if (this.signal.aborted) return
    const grouped = new Map<string, ReviewFinding[]>()
    for (const finding of findings) {
      const source = finding.location.source
      if (source.comparisonID !== this.comparison.identity.comparisonID) continue
      const path = source.path
      const group = grouped.get(path) ?? []
      group.push(finding)
      grouped.set(path, group)
    }
    const previous = this.findingsByPath
    const changed = new Set([...previous.keys(), ...grouped.keys()])
    this.findingsByPath = grouped
    for (const path of changed) {
      const item = this.built.get(path)
      if (!item) continue
      const before = previous.get(path) ?? []
      const after = grouped.get(path) ?? []
      if (before.length === after.length && before.every((fact, i) => fact.id === after[i]?.id))
        continue
      const updated = this.annotateFindings({ ...item, version: this.nextVersion(path) })
      this.built.set(path, updated)
      this.onItem?.(updated)
    }
  }

  private annotateFindings(item: ReviewItem): ReviewItem {
    const sections = (item.annotations ?? []).filter(({ metadata }) => !("finding" in metadata))
    return {
      ...item,
      annotations: [...sections, ...findingAnnotations(this.findingsByPath.get(item.id) ?? [])],
    }
  }

  /** Latest per-file projections when a renderer mounts after earlier in-place updates. */
  currentItems(): readonly ReviewItem[] {
    return this.items().map((item) => this.built.get(item.id) ?? item)
  }

  /**
   * The reader sees these files now: load them and the next few. Files that left the neighborhood
   * keep what they loaded; an unfinished load of one that left is abandoned.
   */
  near(ids: readonly string[]) {
    if (this.signal.aborted) return
    this.visibleIDs = [...ids]
    updateReadingNeighborhood({
      complete: this.complete(),
      ids,
      files: this.files(),
      loads: this.loads,
      pendingLoads: this.pendingLoads,
      explicitOwners: this.explicitOwners,
      view: (path) => this.view(path),
      setWaiting: (path) => this.viewSignal(path)[1]({ phase: "waiting" }),
      load: (path) => this.loadFile(path),
    })
  }

  /** Loads one file now, wherever it is (a jump from the file list or a link). */
  async ensure(path: string, signal?: AbortSignal): Promise<unknown> {
    return this.ensureFile(path, signal, false)
  }

  /** Wait only for verified source, not optional structural or section enrichment. */
  async ensureSource(path: string, signal?: AbortSignal): Promise<unknown> {
    return this.ensureFile(path, signal, true)
  }

  private async ensureFile(path: string, signal: AbortSignal | undefined, sourceOnly: boolean) {
    if (!(await this.inventoryReady(signal))) return
    if (signal?.aborted || this.signal.aborted) return
    const phase = this.view(path).phase
    if (phase !== "waiting" && phase !== "loading") return
    this.explicitOwners.set(path, (this.explicitOwners.get(path) ?? 0) + 1)
    try {
      const pending = this.loadFile(path)
      await waitUntilSettled(
        sourceOnly ? (this.sourceLoads.get(path)?.promise ?? pending) : pending,
        signal,
      )
    } finally {
      this.releaseOwner(path)
    }
  }

  private async inventoryReady(signal?: AbortSignal) {
    if (signal?.aborted || this.signal.aborted) return false
    if (this.complete()) return true
    if (!this.inventoryStarted) return false
    await waitUntilSettled(this.inventorySettled, signal)
    return this.complete() && !signal?.aborted && !this.signal.aborted
  }

  private releaseOwner(path: string) {
    const remaining = (this.explicitOwners.get(path) ?? 1) - 1
    if (remaining) this.explicitOwners.set(path, remaining)
    else this.explicitOwners.delete(path)
    this.near(this.visibleIDs)
  }

  retry(path: string) {
    if (this.signal.aborted) return Promise.resolve()
    this.loads.get(path)?.abort()
    this.loads.delete(path)
    this.pendingLoads.delete(path)
    this.viewSignal(path)[1]({ phase: "waiting" })
    return this.loadFile(path)
  }

  private loadFile(path: string) {
    const pending = this.pendingLoads.get(path)
    if (pending) return pending
    let resolve!: () => void
    const promise = new Promise<void>((done) => (resolve = done))
    const source = { promise, resolve }
    this.sourceLoads.set(path, source)
    const next = this.readFile(path).finally(() => {
      source.resolve()
      if (this.sourceLoads.get(path) === source) this.sourceLoads.delete(path)
      if (this.pendingLoads.get(path) === next) this.pendingLoads.delete(path)
    })
    this.pendingLoads.set(path, next)
    return next
  }

  private async readFile(path: string) {
    const file = this.file(path)
    if (!file || this.controller.signal.aborted) return
    const setView = this.viewSignal(path)[1]
    if (this.unavailableFile(file, setView)) return
    if (!readable(file)) return setView({ phase: "opaque" })
    return this.readReadableFile(path, file, setView)
  }

  private unavailableFile(file: ReviewFile, setView: (view: FileView) => void) {
    if (file.status !== "unavailable") return false
    setView({
      phase: "unavailable",
      reason:
        "The pinned Live base inventory could not be verified; this path is not treated as absent.",
    })
    return true
  }

  private async readReadableFile(
    path: string,
    file: ReviewFile,
    setView: (view: FileView) => void,
  ) {
    const load = new AbortController()
    this.loads.set(path, load)
    const signal = AbortSignal.any([this.controller.signal, load.signal])
    setView({ phase: "loading" })
    try {
      const ready = await this.readFileProjection(path, file, load, signal, setView)
      if (ready && this.ownsLoad(path, load, signal))
        this.publishReadyFile(path, ready.texts, ready.matching, ready.sections, setView)
    } catch (error) {
      if (!this.ownsLoad(path, load, signal)) return
      load.abort(error)
      if (this.texts.has(path) && this.view(path).phase === "ready") return
      setView({ phase: "failed", error: error instanceof Error ? error.message : String(error) })
    } finally {
      if (this.loads.get(path) === load) this.loads.delete(path)
    }
  }

  private async readFileProjection(
    path: string,
    file: ReviewFile,
    load: AbortController,
    signal: AbortSignal,
    setView: (view: FileView) => void,
  ) {
    const texts = await this.loadFileTexts(path, file, signal, setView)
    if (!texts || !this.ownsLoad(path, load, signal)) return undefined
    if (file.status === "unchanged") {
      this.publishReadyFile(path, texts, undefined, undefined, setView)
      return undefined
    }
    this.publishReadyFile(path, texts, undefined, undefined, setView, true)
    this.sourceLoads.get(path)?.resolve()
    const analysis = await this.readAnalysis(path, file, signal)
    if (!this.ownsLoad(path, load, signal)) return undefined
    const matching = await this.matchAnalysis(path, file, analysis)
    if (!this.ownsLoad(path, load, signal)) return undefined
    const sections = await loadFileSections(this.transport, this.comparison, file, signal).catch(
      () => {
        signal.throwIfAborted()
        return undefined
      },
    )
    if (!this.ownsLoad(path, load, signal)) return undefined
    return {
      texts,
      matching,
      sections:
        sections && matching && sections.sourceID !== matching.sourceID ? undefined : sections,
    }
  }

  private ownsLoad(path: string, load: AbortController, signal: AbortSignal) {
    return !signal.aborted && this.loads.get(path) === load
  }

  private async loadFileTexts(
    path: string,
    file: ReviewFile,
    signal: AbortSignal,
    setView: (view: FileView) => void,
  ): Promise<FileTexts | undefined> {
    const sources = await this.readSources(path, file, signal)
    signal.throwIfAborted()
    if (sources.base?.kind === "opaque" || sources.head?.kind === "opaque") {
      setView({ phase: "opaque" })
      return undefined
    }
    return {
      base: sources.base?.kind === "text" ? sources.base.text : null,
      head: sources.head?.kind === "text" ? sources.head.text : null,
    }
  }

  private readSources(path: string, file: ReviewFile, signal: AbortSignal) {
    const read = (side: ReviewFile["base"], sourcePath: string): Promise<SourceText | null> =>
      side
        ? readSourceText(
            this.transport,
            sourceIdentity(this.comparison, path, side, sourcePath || path),
            signal,
          )
        : Promise.resolve(null)
    return Promise.all([
      read(file.base, file.baseInventory.path),
      read(file.head, file.headInventory.path),
    ]).then(([base, head]) => ({ base, head }))
  }

  private readAnalysis(path: string, file: ReviewFile, signal: AbortSignal) {
    return (
      this.transport.analysis?.(
        {
          comparison: this.comparison,
          file,
          base: file.base
            ? sourceIdentity(this.comparison, path, file.base, file.baseInventory.path || path)
            : null,
          head: file.head
            ? sourceIdentity(this.comparison, path, file.head, file.headInventory.path || path)
            : null,
        },
        signal,
      ) ?? Promise.resolve(undefined)
    ).catch(() => undefined)
  }

  private matchAnalysis(path: string, file: ReviewFile, analysis: FileAnalysis | undefined) {
    const base = file.base
      ? sourceIdentity(this.comparison, path, file.base, file.baseInventory.path || path)
      : null
    const head = file.head
      ? sourceIdentity(this.comparison, path, file.head, file.headInventory.path || path)
      : null
    return matchingStructuralAnalysis({
      comparison: this.comparison,
      file,
      path,
      base,
      head,
      analysis,
    })
  }

  private publishReadyFile(
    path: string,
    texts: FileTexts,
    matching: FileAnalysis | undefined,
    sections: LoadedSections | undefined,
    setView: (view: FileView) => void,
    loadingMetadata = false,
  ) {
    const file = this.file(path)
    const projection = readyFileProjection({
      headPath: file?.headInventory.path || path,
      basePath: file?.baseInventory.path || path,
      texts,
      matching,
      sections,
      unchanged: file?.status === "unchanged",
    })
    this.texts.set(path, texts)
    const item = this.annotateFindings({
      ...createSectionAnnotatedItem(path, projection.fileDiff, sections, this.nextVersion(path)),
      ...projection.sectionItems,
    })
    this.built.set(path, item)
    batch(() => {
      setView(
        loadingMetadata
          ? { ...projection.view, sectionState: "loading", degraded: undefined }
          : projection.view,
      )
      this.setFallback(withFallbackPath(this.fallback(), path, projection.structural))
    })
    this.onItem?.(item)
  }
}

export function readyFileProjection(input: {
  headPath: string
  basePath: string
  texts: FileTexts
  matching: FileAnalysis | undefined
  sections: LoadedSections | undefined
  unchanged?: boolean
}) {
  const engineDiff = input.matching?.status === "ready" ? input.matching.diff : undefined
  const structural = engineDiff?.engine === "difftastic" && !engineDiff.degraded
  const fileDiff = input.unchanged
    ? toContextDiff(input.headPath, input.texts)
    : engineDiff
      ? toPierreDiff(engineDiff, input.texts)
      : toLineDiff(
          input.headPath,
          input.basePath !== input.headPath ? input.basePath : undefined,
          input.texts,
        )
  const displaySections = structural ? sectionsFor(input.sections, engineDiff, fileDiff) : undefined
  const views =
    structural &&
    input.sections?.state === "ready" &&
    input.sections.sections.length &&
    !displaySections
      ? { ...input.sections, state: "fallback" as const }
      : input.sections
  return {
    fileDiff,
    structural,
    sectionItems: displaySections,
    view: readyFileView(fileDiff, views, engineDiff?.degraded, input.matching, structural),
  }
}

function sectionsFor(
  sections: LoadedSections | undefined,
  diff: StructuralDiff,
  file: FileDiffMetadata,
) {
  if (!sections) return undefined
  // A slice is optional; never hide readable source on an inconsistent alignment.
  try {
    const slices = sectionItems(diff, file, sections)
    return slices.length ? { slices } : undefined
  } catch {
    return undefined
  }
}

function createSectionAnnotatedItem(
  path: string,
  fileDiff: FileDiffMetadata,
  sections: LoadedSections | undefined,
  version: number,
): ReviewItem {
  return {
    id: path,
    type: "diff",
    fileDiff,
    annotations: sectionAnnotations(sections?.sections ?? [], path),
    version,
  }
}

function readyFileView(
  fileDiff: FileDiffMetadata,
  sections: LoadedSections | undefined,
  engineFailure: string | undefined,
  matching: FileAnalysis | undefined,
  structural: boolean,
): Extract<FileView, { phase: "ready" }> {
  const degraded = degradedReason(engineFailure, matching)
  return {
    phase: "ready",
    engine: structural ? "structural" : "line",
    ...lineCounts(fileDiff),
    regions: pierreRegions(fileDiff),
    sectionState: sections?.state ?? "unavailable",
    ...(degraded ? { degraded } : {}),
  }
}

function withFallbackPath(current: ReadonlySet<string>, path: string, structural: boolean) {
  const next = new Set(current)
  if (structural) next.delete(path)
  else next.add(path)
  return next
}

function degradedReason(
  engineFailure: string | undefined,
  matching: FileAnalysis | undefined,
): string | undefined {
  if (engineFailure) return engineFailure
  if (matching?.status === "unavailable")
    return `Structural source unavailable: ${matching.reason ?? "unknown reason"}`
  if (!matching) return "Structural result unavailable or mismatched; showing a line diff."
  return undefined
}
