import { Buffer } from "node:buffer"
import { performance } from "node:perf_hooks"
import { SYMBOL_PRODUCER_VERSION } from "../../code-review/symbols/manifest.ts"
import type { InternalSymbolFact } from "../../code-review/symbols/worker-protocol.ts"
import { grammarForPath } from "../../code-review/symbols/manifest.ts"
import { readSource, validSourcePath } from "../source.ts"
import {
  CandidateHeap,
  FACT_PAGE,
  MAX_FILES,
  MAX_SCANNED_SYMBOLS,
  MAX_TOTAL_SOURCE_BYTES,
  SEARCH_CONTEXT_CHARS,
  contentHash,
  encodeHit,
  fileFactID,
  fullSourceRange,
  referenceFor,
  renderCode,
  sourceIdentity,
  sourceLineRange,
  type FileWork,
  type ParseState,
  type Permission,
  type Principal,
  type SourceIndexMetrics,
} from "./model.ts"
import { rankFile, rankSymbol, sourceLineMatches, type SearchMatch } from "./ranking.ts"
import type { SourceSearchHit, SourceSearchInput, SourceSearchRange } from "./contract.ts"
import { ContextSourceSearchStore } from "./store.ts"
import { parseSelectedSources } from "./parser.ts"

type CoverageReason = "source-limit" | "byte-limit" | "unreadable-source" | "fact-limit" | null
type RankedSourceHit = SourceSearchHit & { path: string; qualifiedName: string }
type IndexSearchResult = {
  candidates: RankedSourceHit[]
  totalCandidates: number
  selectedFiles: number
  scannedFiles: number
  omittedFiles: number
  reason: CoverageReason
  metrics: SourceIndexMetrics
}

function firstFact(
  store: ContextSourceSearchStore,
  factID: string,
): InternalSymbolFact | undefined {
  return store.pageFacts(factID, 0, 1)[0]
}

export async function indexSelectedSources(input: {
  root: string
  allow: Permission
  principal: Principal
  workspaceID: string
  selectionID: string
  revision: string | null
  files: readonly string[]
  args: SourceSearchInput
  terms: string[]
  store: ContextSourceSearchStore
}): Promise<IndexSearchResult> {
  const { root, allow, principal, workspaceID, selectionID, revision, args, terms, store } = input
  const selected = [...new Set(input.files)].filter(validSourcePath)
  const ordered = selected.sort(
    (left, right) =>
      Number(right === args.query) - Number(left === args.query) || left.localeCompare(right),
  )
  const files = ordered.slice(0, MAX_FILES)
  const heap = new CandidateHeap()
  const touchedFacts = new Set<string>()
  const metrics: SourceIndexMetrics = {
    filesRead: 0,
    bytesRead: 0,
    cacheHits: 0,
    parsedFiles: 0,
    indexedFactBytes: 0,
    indexingElapsedMs: 0,
    indexingCpuMs: 0,
    indexingRssBeforeBytes: process.memoryUsage().rss,
    indexingRssAfterBytes: process.memoryUsage().rss,
  }
  let scannedFiles = 0
  let omittedFiles = Math.max(0, ordered.length - files.length)
  let reason: CoverageReason = omittedFiles ? "source-limit" : null
  let omittedWithinLimit = 0
  let scannedSymbols = 0
  let stop = false
  let reachedFactLimit = false
  let indexingRssCaptured = false
  let pending: FileWork[] = []

  const addCandidate = (candidate: {
    path: string
    source: string
    hash: string
    factID: string
    parseState: ParseState
    symbol: InternalSymbolFact["symbol"] | null
    range: SourceSearchRange
    match: SearchMatch
  }) => {
    const source = sourceIdentity({
      workspaceID,
      selectionID,
      revision,
      path: candidate.path,
      hash: candidate.hash,
    })
    const reference = referenceFor({
      workspaceID,
      selectionID,
      revision,
      path: candidate.path,
      sourceID: source.id,
      contentHash: candidate.hash,
      factID: candidate.factID,
      symbolID: candidate.symbol?.id ?? null,
      range: candidate.range,
      parseState: candidate.parseState,
    })
    const rendered = renderCode(
      candidate.source,
      candidate.range,
      candidate.match.line,
      SEARCH_CONTEXT_CHARS,
    )
    heap.add({
      id: encodeHit(reference),
      source,
      symbol: candidate.symbol
        ? {
            id: candidate.symbol.id,
            name: candidate.symbol.name,
            qualifiedName: candidate.symbol.qualifiedName,
            kind: candidate.symbol.kind,
          }
        : null,
      range: candidate.range,
      parseState: candidate.parseState,
      matchKind: candidate.match.matchKind,
      score: candidate.match.score,
      context: rendered.code,
      truncated: rendered.truncated,
      path: candidate.path,
      qualifiedName: candidate.symbol?.qualifiedName ?? "",
    })
  }

  const fallbackCandidate = (
    file: FileWork,
    state: ParseState,
    matches: ReturnType<typeof sourceLineMatches>,
  ) => {
    const match = rankFile({
      query: args.query,
      terms,
      path: file.path,
      literalLines: matches.literalLines,
      termLines: matches.termLines,
    })
    if (!match) return
    const range =
      match.matchKind === "literal"
        ? sourceLineRange(file.source, match.line)
        : fullSourceRange(file.source)
    addCandidate({
      path: file.path,
      source: file.source,
      hash: file.contentHash,
      factID: file.factID,
      parseState: state,
      symbol: null,
      range,
      match,
    })
  }

  const scanFile = (file: FileWork, state: ParseState, symbolCount: number): boolean => {
    const matches = sourceLineMatches(file.source, args.query, terms)
    if (file.path === args.query) {
      const fact = state === "parsed" && symbolCount > 0 ? firstFact(store, file.factID) : undefined
      const range = fact?.symbol.range ?? fullSourceRange(file.source)
      addCandidate({
        path: file.path,
        source: file.source,
        hash: file.contentHash,
        factID: file.factID,
        parseState: state,
        symbol: fact?.symbol ?? null,
        range,
        match: { score: 1_600, matchKind: "path", line: range.startLine },
      })
      return true
    }

    let symbolMatchCount = 0
    let literalSymbolMatch = false
    if (state === "parsed") {
      for (let offset = 0; offset < symbolCount; offset += FACT_PAGE) {
        principal.signal?.throwIfAborted()
        const page = store.pageFacts(file.factID, offset, FACT_PAGE)
        for (const fact of page) {
          if (scannedSymbols >= MAX_SCANNED_SYMBOLS) {
            stop = true
            reachedFactLimit = true
            return false
          }
          scannedSymbols++
          const match = rankSymbol({
            query: args.query,
            terms,
            path: file.path,
            fact,
            literalLines: matches.literalLines,
            termLines: matches.termLines,
          })
          if (!match) continue
          symbolMatchCount++
          literalSymbolMatch ||= match.matchKind === "literal"
          addCandidate({
            path: file.path,
            source: file.source,
            hash: file.contentHash,
            factID: file.factID,
            parseState: state,
            symbol: fact.symbol,
            range: fact.symbol.range,
            match,
          })
        }
      }
    }
    if ((matches.literalLines.length > 0 && !literalSymbolMatch) || state !== "parsed") {
      fallbackCandidate(file, state, matches)
    } else if (symbolMatchCount === 0) {
      fallbackCandidate(file, state, matches)
    }
    return true
  }

  const flushPending = async () => {
    if (pending.length === 0) return
    const filesByFact = new Map<string, FileWork[]>()
    for (const file of pending) {
      const group = filesByFact.get(file.factID) ?? []
      group.push(file)
      filesByFact.set(file.factID, group)
    }
    const unique = [...filesByFact.values()].map((group) => group[0]!)
    const cpuBefore = process.cpuUsage()
    const started = performance.now()
    const rssBefore = process.memoryUsage().rss
    if (!indexingRssCaptured) {
      metrics.indexingRssBeforeBytes = rssBefore
      indexingRssCaptured = true
    }
    const parsed = await parseSelectedSources(
      unique.map((file) => ({ path: file.path, source: file.source, indexID: file.factID })),
      principal.signal ?? new AbortController().signal,
    )
    const parsedByFact = new Map(parsed.map((result) => [result.indexID, result]))
    for (const sourceFile of unique) {
      const result = parsedByFact.get(sourceFile.factID)
      if (!result) throw new Error("Source parser omitted a selected file")
      metrics.parsedFiles++
      if (result.state !== "unavailable") {
        metrics.indexedFactBytes += store.writeIndex({
          factID: sourceFile.factID,
          contentHash: sourceFile.contentHash,
          producerVersion: SYMBOL_PRODUCER_VERSION,
          state: result.state,
          facts: result.facts,
        })
        touchedFacts.add(sourceFile.factID)
      }
    }
    const cpu = process.cpuUsage(cpuBefore)
    metrics.indexingElapsedMs += performance.now() - started
    metrics.indexingCpuMs += (cpu.user + cpu.system) / 1_000
    metrics.indexingRssAfterBytes = process.memoryUsage().rss
    for (let index = 0; index < pending.length; index++) {
      const file = pending[index]!
      const result = parsedByFact.get(file.factID)
      if (
        !result ||
        !scanFile(file, result.state, result.state === "unavailable" ? 0 : result.facts.length)
      ) {
        const skipped = pending.length - index
        omittedFiles += skipped
        omittedWithinLimit += skipped
        break
      }
      scannedFiles++
    }
    pending = []
  }

  try {
    for (let index = 0; index < files.length; index++) {
      principal.signal?.throwIfAborted()
      if (stop) break
      const path = files[index]!
      if (!(await allow(path, principal, root))) continue
      let source: string
      try {
        source = await readSource(root, path)
      } catch {
        principal.signal?.throwIfAborted()
        omittedFiles++
        omittedWithinLimit++
        reason ??= "unreadable-source"
        continue
      }
      const bytes = Buffer.byteLength(source, "utf8")
      metrics.filesRead++
      metrics.bytesRead += bytes
      if (metrics.bytesRead > MAX_TOTAL_SOURCE_BYTES) {
        omittedFiles += files.length - index
        omittedWithinLimit += files.length - index
        reason = "byte-limit"
        stop = true
        break
      }
      const hash = contentHash(source)
      const factID = fileFactID(hash, path)
      const file = { path, source, contentHash: hash, factID }
      const metadata = store.index(factID)
      if (
        metadata &&
        metadata.content_hash === hash &&
        metadata.producer_version === SYMBOL_PRODUCER_VERSION
      ) {
        metrics.cacheHits++
        touchedFacts.add(factID)
        if (!scanFile(file, metadata.state, metadata.symbol_count)) {
          omittedFiles++
          omittedWithinLimit++
          break
        }
        scannedFiles++
        continue
      }
      if (!grammarForPath(path)) {
        store.writeIndex({
          factID,
          contentHash: hash,
          producerVersion: SYMBOL_PRODUCER_VERSION,
          state: "no-grammar",
          facts: [],
        })
        touchedFacts.add(factID)
        if (!scanFile(file, "no-grammar", 0)) {
          omittedFiles++
          omittedWithinLimit++
          break
        }
        scannedFiles++
        continue
      }
      pending.push(file)
      if (pending.length >= 16) await flushPending()
    }
    await flushPending()
  } finally {
    store.touchMany(touchedFacts)
  }

  if (reachedFactLimit) {
    reason = "fact-limit"
    omittedFiles += Math.max(0, files.length - scannedFiles - omittedWithinLimit)
  }
  return {
    candidates: heap.sorted(),
    totalCandidates: heap.total,
    selectedFiles: selected.length,
    scannedFiles,
    omittedFiles,
    reason,
    metrics,
  }
}
