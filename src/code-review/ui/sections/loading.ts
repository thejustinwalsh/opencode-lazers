import type {
  CodeReviewComparison,
  CodeReviewSection,
  CodeReviewSectionPage,
  CodeReviewSourceIdentity,
  CodeReviewSymbolPage,
} from "../../contract.ts"
import type { ReviewFile } from "../model/files.ts"
import type { CodeReviewRange, CodeReviewSymbolIdentity } from "../../discussions/contract.ts"
import type { ReviewTransport } from "../transport.ts"

// The native symbol store caps each index at 10,000 symbols and each section index at 20,000;
// transports request 100 rows per page. Keep malformed streams from growing these reads forever.
const MAX_SYMBOL_PAGES = 100
const MAX_SECTION_PAGES = 200

export type LoadedSections = {
  state: CodeReviewSectionPage["state"]
  sections: CodeReviewSection[]
  sourceID: string
  sectionsID: string
}

/** Load every identity-bound page for a file before publishing its annotations. */
export async function loadFileSections(
  transport: Pick<ReviewTransport, "sections">,
  comparison: CodeReviewComparison,
  file: ReviewFile,
  signal: AbortSignal,
): Promise<LoadedSections | undefined> {
  const sections = transport.sections
  if (!sections) return undefined
  const headPath = file.headInventory.path || file.path
  const basePath = file.baseInventory.path || file.path
  const request = {
    comparisonID: comparison.identity.comparisonID,
    path: headPath,
    ...(basePath !== headPath ? { previousPath: basePath } : {}),
    baseSide: file.baseSide,
    headSide: file.headSide,
  }
  return readSectionPages(sections, comparison, request, signal)
}

async function readSectionPages(
  fetchSections: NonNullable<ReviewTransport["sections"]>,
  comparison: CodeReviewComparison,
  request: {
    comparisonID: string
    path: string
    previousPath?: string
    baseSide: ReviewFile["baseSide"]
    headSide: ReviewFile["headSide"]
  },
  signal: AbortSignal,
): Promise<LoadedSections | undefined> {
  const sections: CodeReviewSection[] = []
  let cursor: string | null = null
  let pages = 0
  let identity: Pick<LoadedSections, "state" | "sourceID" | "sectionsID"> | undefined
  const cursors = new Set<string>()
  for (;;) {
    signal.throwIfAborted()
    if (++pages > MAX_SECTION_PAGES)
      throw new Error("Changed section history exceeds its navigation limit.")
    const page = await fetchSections(request, cursor, signal)
    identity = sectionPageIdentity(page, comparison, identity)
    sections.push(...page.sections)
    const nextCursor = sectionCursor(page.nextCursor, cursors)
    if (!nextCursor) break
    cursor = nextCursor
  }
  signal.throwIfAborted()
  if (!identity) return undefined
  return { ...identity, sections }
}

function sectionPageIdentity(
  page: CodeReviewSectionPage,
  comparison: CodeReviewComparison,
  current: Pick<LoadedSections, "state" | "sourceID" | "sectionsID"> | undefined,
) {
  if (
    page.comparison.comparisonID !== comparison.identity.comparisonID ||
    JSON.stringify(page.comparison) !== JSON.stringify(comparison.identity)
  )
    throw new Error("Changed sections do not match the selected comparison.")
  const next = { state: page.state, sourceID: page.sourceID, sectionsID: page.sectionsID }
  if (current && JSON.stringify(current) !== JSON.stringify(next))
    throw new Error("Changed sections changed identity between pages.")
  return next
}

function sectionCursor(cursor: string | null, seen: Set<string>) {
  if (cursor && seen.has(cursor)) throw new Error("Changed section paging did not advance.")
  if (cursor) seen.add(cursor)
  return cursor
}

export async function exactSymbolForRange(
  transport: Pick<ReviewTransport, "symbols">,
  source: CodeReviewSourceIdentity,
  range: CodeReviewRange,
  signal: AbortSignal,
): Promise<CodeReviewSymbolIdentity | undefined> {
  if (!transport.symbols) return undefined
  let cursor: string | null = null
  let indexID: string | undefined
  let pages = 0
  const cursors = new Set<string>()
  for (;;) {
    signal.throwIfAborted()
    if (++pages > MAX_SYMBOL_PAGES)
      throw new Error("Pinned symbol history exceeds its navigation limit.")
    const page = await transport.symbols(source, cursor, signal)
    indexID = symbolPageIndex(page, source, indexID)
    if (page.state !== "parsed") return undefined
    const symbol = page.symbols.find((entry) => containsRange(entry.range, range))
    if (symbol) return symbolIdentity(page, symbol)
    const nextCursor = symbolCursor(page.nextCursor, cursors)
    if (!nextCursor) return undefined
    cursor = nextCursor
  }
}

function symbolPageIndex(
  page: CodeReviewSymbolPage,
  source: CodeReviewSourceIdentity,
  currentIndexID: string | undefined,
) {
  if (
    JSON.stringify(page.source) !== JSON.stringify(source) ||
    (currentIndexID !== undefined && page.indexID !== currentIndexID)
  )
    throw new Error("Pinned symbol pages changed identity.")
  return page.indexID
}

function symbolCursor(cursor: string | null, seen: Set<string>) {
  if (cursor && seen.has(cursor)) throw new Error("Pinned symbol paging did not advance.")
  if (cursor) seen.add(cursor)
  return cursor
}

function symbolIdentity(
  page: CodeReviewSymbolPage,
  symbol: CodeReviewSymbolPage["symbols"][number],
): CodeReviewSymbolIdentity {
  return {
    id: symbol.id,
    name: symbol.name,
    qualifiedName: symbol.qualifiedName,
    kind: symbol.kind,
    startLine: symbol.range.startLine,
    endLine: symbol.range.endLine,
    range: symbol.range,
    textHash: symbol.textHash,
    producerVersion: page.producerVersion,
  }
}

function containsRange(
  outer: CodeReviewSymbolPage["symbols"][number]["range"],
  inner: CodeReviewRange,
) {
  return (
    (inner.startLine > outer.startLine ||
      (inner.startLine === outer.startLine && inner.startCol >= outer.startCol)) &&
    (inner.endLine < outer.endLine ||
      (inner.endLine === outer.endLine && inner.endCol <= outer.endCol))
  )
}
