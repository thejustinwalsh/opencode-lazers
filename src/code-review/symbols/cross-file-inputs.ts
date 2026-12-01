import type { CodeReviewSide, CodeReviewSourceIdentity } from "../contract.ts"
import type { CodeReviewResolver } from "../comparisons/resolver.ts"
import type { StoredCodeReviewFile } from "../comparisons/store.ts"
import { MAX_SYMBOL_SOURCE_BYTES } from "./limits.ts"
import type { InternalSymbolFact } from "./worker-protocol.ts"

const MAX_CROSS_FILE_PATHS = 16
const MAX_CROSS_FILE_SOURCE_BYTES = 16_000_000
const MAX_CROSS_FILE_SYMBOLS = 20_000

type ParsedSymbolSource = {
  indexID: string | null
  state: "parsed" | "syntax-error" | "no-grammar" | "unavailable"
  facts: InternalSymbolFact[]
}

type CrossFileCandidatePair = {
  base: { path: string | null; facts: readonly InternalSymbolFact[] }
  head: { path: string | null; facts: readonly InternalSymbolFact[] }
}

export type CrossFileBuild = {
  state: "ready" | "fallback" | "unavailable"
  candidates: CrossFileCandidatePair[]
  indexIDs: string[]
}

type CrossFileInputs = {
  resolver: CodeReviewResolver
  comparisonID: string
  selectedBasePath: string
  selectedHeadPath: string
  selectedBaseSide: CodeReviewSide
  selectedHeadSide: CodeReviewSide
  signal: AbortSignal
  indexSource: (
    source: CodeReviewSourceIdentity,
    signal: AbortSignal,
  ) => Promise<ParsedSymbolSource>
}

type IndexedCrossFilePath =
  | {
      state: "ready"
      candidate: CrossFileCandidatePair
      sourceBytes: number
      symbolCount: number
    }
  | { state: "fallback" | "unavailable" }

type PathFailure = { ok: false; state: "fallback" | "unavailable" }
type PathFiles =
  | { ok: true; base: StoredCodeReviewFile; head: StoredCodeReviewFile }
  | PathFailure
type SizedPathFiles = { ok: true; base: StoredCodeReviewFile; head: StoredCodeReviewFile; bytes: number }
  | PathFailure
type IndexedPathSides =
  | { ok: true; base: ParsedSymbolSource; head: ParsedSymbolSource }
  | PathFailure
type PinnedComparison = NonNullable<ReturnType<CodeReviewResolver["store"]["comparison"]>>

function emptyParsedSource(): ParsedSymbolSource {
  return { indexID: null, state: "parsed", facts: [] }
}

function crossFileBuild(
  state: CrossFileBuild["state"],
  candidates: CrossFileCandidatePair[],
  indexIDs: Set<string>,
): CrossFileBuild {
  return { state, candidates, indexIDs: [...indexIDs].sort() }
}

function crossFileState(source: ParsedSymbolSource): "fallback" | "unavailable" {
  return source.state === "unavailable" ? "unavailable" : "fallback"
}

function sourceSize(file: StoredCodeReviewFile): number | undefined {
  if (file.kind === "absent") return 0
  return file.size ?? undefined
}

function emptyCrossFileBuild(state: CrossFileBuild["state"]): CrossFileBuild {
  return { state, candidates: [], indexIDs: [] }
}

function changedPaths(input: CrossFileInputs): { path: string }[] {
  return input.resolver.repository.read((db) =>
    db
      .query<{ path: string }, [string, string, CodeReviewSide, CodeReviewSide, number]>(
        `SELECT DISTINCT path FROM code_review_files
         WHERE project_directory=? AND comparison_id=? AND changed=1
           AND side IN (?,?)
           AND (
             lower(path) GLOB '*.ts' OR lower(path) GLOB '*.mts' OR
             lower(path) GLOB '*.cts' OR lower(path) GLOB '*.tsx' OR
             lower(path) GLOB '*.js' OR lower(path) GLOB '*.mjs' OR
             lower(path) GLOB '*.cjs' OR lower(path) GLOB '*.jsx' OR
             lower(path) GLOB '*.rs' OR lower(path) GLOB '*.py' OR
             lower(path) GLOB '*.pyi'
           )
         ORDER BY path LIMIT ?`,
      )
      .all(
        input.resolver.repository.projectDirectory,
        input.comparisonID,
        input.selectedBaseSide,
        input.selectedHeadSide,
        MAX_CROSS_FILE_PATHS + 1,
      ),
  )
}

async function indexSide(
  resolver: CodeReviewResolver,
  comparison: NonNullable<ReturnType<CodeReviewResolver["store"]["comparison"]>>,
  file: StoredCodeReviewFile,
  signal: AbortSignal,
  indexSource: CrossFileInputs["indexSource"],
): Promise<ParsedSymbolSource> {
  if (file.kind === "absent") return emptyParsedSource()
  if (file.kind !== "text" && file.kind !== "unknown")
    return { indexID: null, state: "unavailable", facts: [] }
  if (file.size === null || file.size > MAX_SYMBOL_SOURCE_BYTES)
    return { indexID: null, state: "unavailable", facts: [] }
  try {
    const source = resolver.sourceIdentity(comparison, file.side, file.path)
    return await indexSource(source, signal)
  } catch {
    signal.throwIfAborted()
    return { indexID: null, state: "unavailable", facts: [] }
  }
}

function readPathFiles(input: CrossFileInputs, path: string): PathFiles {
  const base = input.resolver.store.file(input.comparisonID, input.selectedBaseSide, path)
  const head = input.resolver.store.file(input.comparisonID, input.selectedHeadSide, path)
  if (!base || !head || base.status === "conflicted" || head.status === "conflicted")
    return { ok: false, state: "fallback" }
  return { ok: true, base, head }
}

function sizePathFiles(files: PathFiles): SizedPathFiles {
  if (!files.ok) return files
  const baseSize = sourceSize(files.base)
  const headSize = sourceSize(files.head)
  if (baseSize === undefined || headSize === undefined)
    return { ok: false, state: "unavailable" }
  const bytes = baseSize + headSize
  if (!Number.isSafeInteger(bytes) || bytes > MAX_CROSS_FILE_SOURCE_BYTES)
    return { ok: false, state: "fallback" }
  return { ...files, bytes }
}

async function indexPathSides(
  input: CrossFileInputs,
  comparison: PinnedComparison,
  files: SizedPathFiles,
  indexIDs: Set<string>,
): Promise<IndexedPathSides> {
  if (!files.ok) return files
  const { resolver, signal, indexSource } = input
  const base = await indexSide(resolver, comparison, files.base, signal, indexSource)
  signal.throwIfAborted()
  if (base.indexID) indexIDs.add(base.indexID)
  if (base.state !== "parsed") return { ok: false, state: crossFileState(base) }

  const head = await indexSide(resolver, comparison, files.head, signal, indexSource)
  signal.throwIfAborted()
  if (head.indexID) indexIDs.add(head.indexID)
  if (head.state !== "parsed") return { ok: false, state: crossFileState(head) }
  return { ok: true, base, head }
}

async function indexCrossFilePath(
  input: CrossFileInputs,
  comparison: PinnedComparison,
  path: string,
  indexIDs: Set<string>,
): Promise<IndexedCrossFilePath> {
  input.signal.throwIfAborted()
  const files = readPathFiles(input, path)
  if (!files.ok) return { state: files.state }
  const sized = sizePathFiles(files)
  if (!sized.ok) return { state: sized.state }
  const indexed = await indexPathSides(input, comparison, sized, indexIDs)
  if (!indexed.ok) return { state: indexed.state }

  return {
    state: "ready",
    sourceBytes: sized.bytes,
    symbolCount: indexed.base.facts.length + indexed.head.facts.length,
    candidate: {
      base: {
        path: sized.base.kind === "absent" ? null : path,
        facts: indexed.base.facts,
      },
      head: {
        path: sized.head.kind === "absent" ? null : path,
        facts: indexed.head.facts,
      },
    },
  }
}

async function scanChangedPaths(
  input: CrossFileInputs,
  comparison: PinnedComparison,
  paths: readonly { path: string }[],
): Promise<CrossFileBuild> {
  const { signal } = input
  let sourceBytes = 0
  let symbolCount = 0
  const candidates: CrossFileCandidatePair[] = []
  const indexIDs = new Set<string>()
  for (const { path } of paths) {
    signal.throwIfAborted()
    const indexed = await indexCrossFilePath(input, comparison, path, indexIDs)
    if (indexed.state !== "ready")
      return crossFileBuild(indexed.state, [], indexIDs)
    sourceBytes += indexed.sourceBytes
    if (!Number.isSafeInteger(sourceBytes) || sourceBytes > MAX_CROSS_FILE_SOURCE_BYTES)
      return crossFileBuild("fallback", [], indexIDs)
    symbolCount += indexed.symbolCount
    if (symbolCount > MAX_CROSS_FILE_SYMBOLS)
      return crossFileBuild("fallback", [], indexIDs)
    candidates.push(indexed.candidate)
  }
  return crossFileBuild("ready", candidates, indexIDs)
}

/** Load a bounded set of changed, pinned declaration facts before claiming cross-file absence. */
export async function readCrossFileInputs(input: CrossFileInputs): Promise<CrossFileBuild> {
  const { resolver, comparisonID, signal } = input
  signal.throwIfAborted()
  const comparison = resolver.store.comparison(comparisonID)
  if (!comparison) return emptyCrossFileBuild("unavailable")
  if (input.selectedBasePath !== input.selectedHeadPath) return emptyCrossFileBuild("ready")

  const paths = changedPaths(input)
  signal.throwIfAborted()
  if (paths.length > MAX_CROSS_FILE_PATHS) return emptyCrossFileBuild("fallback")
  return scanChangedPaths(input, comparison, paths)
}
