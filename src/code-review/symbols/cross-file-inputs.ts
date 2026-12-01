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

function crossFileState(source: ParsedSymbolSource): CrossFileBuild["state"] {
  return source.state === "unavailable" ? "unavailable" : "fallback"
}

function sourceSize(file: StoredCodeReviewFile): number | undefined {
  if (file.kind === "absent") return 0
  return file.size ?? undefined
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

/** Load a bounded set of changed, pinned declaration facts before claiming cross-file absence. */
export async function readCrossFileInputs(input: CrossFileInputs): Promise<CrossFileBuild> {
  const { resolver, comparisonID, signal } = input
  signal.throwIfAborted()
  const comparison = resolver.store.comparison(comparisonID)
  if (!comparison) return { state: "unavailable", candidates: [], indexIDs: [] }
  if (input.selectedBasePath !== input.selectedHeadPath)
    return { state: "ready", candidates: [], indexIDs: [] }
  const paths = resolver.repository.read((db) =>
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
        resolver.repository.projectDirectory,
        comparisonID,
        input.selectedBaseSide,
        input.selectedHeadSide,
        MAX_CROSS_FILE_PATHS + 1,
      ),
  )
  signal.throwIfAborted()
  if (paths.length > MAX_CROSS_FILE_PATHS)
    return { state: "fallback", candidates: [], indexIDs: [] }

  let sourceBytes = 0
  let symbolCount = 0
  const candidates: CrossFileCandidatePair[] = []
  const indexIDs = new Set<string>()
  for (const { path } of paths) {
    signal.throwIfAborted()
    const baseFile = resolver.store.file(comparisonID, input.selectedBaseSide, path)
    const headFile = resolver.store.file(comparisonID, input.selectedHeadSide, path)
    if (!baseFile || !headFile) return crossFileBuild("fallback", candidates, indexIDs)
    if (baseFile.status === "conflicted" || headFile.status === "conflicted")
      return crossFileBuild("fallback", candidates, indexIDs)
    const baseSize = sourceSize(baseFile)
    const headSize = sourceSize(headFile)
    if (baseSize === undefined || headSize === undefined)
      return crossFileBuild("unavailable", candidates, indexIDs)
    sourceBytes += baseSize + headSize
    if (!Number.isSafeInteger(sourceBytes) || sourceBytes > MAX_CROSS_FILE_SOURCE_BYTES)
      return crossFileBuild("fallback", candidates, indexIDs)

    const base = await indexSide(resolver, comparison, baseFile, signal, input.indexSource)
    if (base.indexID) indexIDs.add(base.indexID)
    if (base.state !== "parsed") return crossFileBuild(crossFileState(base), candidates, indexIDs)

    const head = await indexSide(resolver, comparison, headFile, signal, input.indexSource)
    if (head.indexID) indexIDs.add(head.indexID)
    if (head.state !== "parsed") return crossFileBuild(crossFileState(head), candidates, indexIDs)

    symbolCount += base.facts.length + head.facts.length
    if (symbolCount > MAX_CROSS_FILE_SYMBOLS)
      return crossFileBuild("fallback", candidates, indexIDs)
    candidates.push({
      base: {
        path: baseFile.kind === "absent" ? null : path,
        facts: base.facts,
      },
      head: {
        path: headFile.kind === "absent" ? null : path,
        facts: head.facts,
      },
    })
  }
  return crossFileBuild("ready", candidates, indexIDs)
}
