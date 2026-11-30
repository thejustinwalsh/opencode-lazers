import type { InternalSymbolFact } from "../../code-review/symbols/worker-protocol.ts"
import type { SourceSearchHit, SourceSearchInput, SourceSearchRange } from "./contract.ts"
import {
  CandidateHeap,
  FACT_PAGE,
  MAX_SCANNED_SYMBOLS,
  SEARCH_CONTEXT_CHARS,
  encodeHit,
  fullSourceRange,
  referenceFor,
  renderCode,
  sourceIdentity,
  sourceLineRange,
  type FileWork,
  type ParseState,
} from "./model.ts"
import { rankFile, rankSymbol, sourceLineMatches, type SearchMatch } from "./ranking.ts"
import { ContextSourceSearchStore } from "./store.ts"

type ScanContext = {
  workspaceID: string
  selectionID: string
  revision: string | null
  args: SourceSearchInput
  terms: string[]
  store: ContextSourceSearchStore
  heap: CandidateHeap
}

type RankedCandidate = SourceSearchHit & { path: string; qualifiedName: string }
type ScanResult = { scannedSymbols: number; reachedFactLimit: boolean }

function addCandidate(input: {
  context: ScanContext
  file: FileWork
  parseState: ParseState
  symbol: InternalSymbolFact["symbol"] | null
  range: SourceSearchRange
  match: SearchMatch
}): void {
  const { context, file, parseState, symbol, range, match } = input
  const source = sourceIdentity({
    workspaceID: context.workspaceID,
    selectionID: context.selectionID,
    revision: context.revision,
    path: file.path,
    hash: file.contentHash,
  })
  const reference = referenceFor({
    workspaceID: context.workspaceID,
    selectionID: context.selectionID,
    revision: context.revision,
    path: file.path,
    sourceID: source.id,
    contentHash: file.contentHash,
    factID: file.factID,
    symbolID: symbol?.id ?? null,
    range,
    parseState,
  })
  const rendered = renderCode(file.source, range, match.line, SEARCH_CONTEXT_CHARS)
  context.heap.add({
    id: encodeHit(reference),
    source,
    symbol: symbol
      ? {
          id: symbol.id,
          name: symbol.name,
          qualifiedName: symbol.qualifiedName,
          kind: symbol.kind,
        }
      : null,
    range,
    parseState,
    matchKind: match.matchKind,
    score: match.score,
    context: rendered.code,
    truncated: rendered.truncated,
    path: file.path,
    qualifiedName: symbol?.qualifiedName ?? "",
  })
}

function fallbackCandidate(
  context: ScanContext,
  file: FileWork,
  parseState: ParseState,
  matches: ReturnType<typeof sourceLineMatches>,
): void {
  const match = rankFile({
    query: context.args.query,
    terms: context.terms,
    path: file.path,
    literalLines: matches.literalLines,
    termLines: matches.termLines,
  })
  if (!match) return
  const range =
    match.matchKind === "literal"
      ? sourceLineRange(file.source, match.line)
      : fullSourceRange(file.source)
  addCandidate({ context, file, parseState, symbol: null, range, match })
}

function exactPathCandidate(
  context: ScanContext,
  file: FileWork,
  parseState: ParseState,
  symbolCount: number,
): void {
  const first =
    parseState === "parsed" && symbolCount > 0
      ? context.store.pageFacts(file.factID, 0, 1)[0]
      : undefined
  const symbol = first?.symbol ?? null
  const range = symbol?.range ?? fullSourceRange(file.source)
  addCandidate({
    context,
    file,
    parseState,
    symbol,
    range,
    match: { score: 1_600, matchKind: "path", line: range.startLine },
  })
}

function scanSymbolFacts(input: {
  context: ScanContext
  file: FileWork
  matches: ReturnType<typeof sourceLineMatches>
  symbolCount: number
  alreadyScanned: number
}): ScanResult & { matchCount: number; literalMatch: boolean } {
  const { context, file, matches, symbolCount, alreadyScanned } = input
  let scannedSymbols = 0
  let matchCount = 0
  let literalMatch = false
  for (let offset = 0; offset < symbolCount; offset += FACT_PAGE) {
    const facts = context.store.pageFacts(file.factID, offset, FACT_PAGE)
    for (const fact of facts) {
      if (alreadyScanned + scannedSymbols >= MAX_SCANNED_SYMBOLS)
        return { scannedSymbols, reachedFactLimit: true, matchCount, literalMatch }
      scannedSymbols++
      const match = rankSymbol({
        query: context.args.query,
        terms: context.terms,
        path: file.path,
        fact,
        literalLines: matches.literalLines,
        termLines: matches.termLines,
      })
      if (!match) continue
      matchCount++
      literalMatch ||= match.matchKind === "literal"
      addCandidate({
        context,
        file,
        parseState: "parsed",
        symbol: fact.symbol,
        range: fact.symbol.range,
        match,
      })
    }
  }
  return { scannedSymbols, reachedFactLimit: false, matchCount, literalMatch }
}

export function scanIndexedFile(
  context: ScanContext,
  file: FileWork,
  parseState: ParseState,
  symbolCount: number,
  alreadyScanned: number,
): ScanResult {
  const matches = sourceLineMatches(file.source, context.args.query, context.terms)
  if (file.path === context.args.query) {
    exactPathCandidate(context, file, parseState, symbolCount)
    return { scannedSymbols: 0, reachedFactLimit: false }
  }

  const symbols =
    parseState === "parsed"
      ? scanSymbolFacts({ context, file, matches, symbolCount, alreadyScanned })
      : { scannedSymbols: 0, reachedFactLimit: false, matchCount: 0, literalMatch: false }
  if (symbols.reachedFactLimit) return symbols

  if (
    (matches.literalLines.length > 0 && !symbols.literalMatch) ||
    parseState !== "parsed" ||
    symbols.matchCount === 0
  )
    fallbackCandidate(context, file, parseState, matches)
  return { scannedSymbols: symbols.scannedSymbols, reachedFactLimit: false }
}

export type { RankedCandidate }
