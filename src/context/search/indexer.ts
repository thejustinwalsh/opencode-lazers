import { Buffer } from "node:buffer"
import { performance } from "node:perf_hooks"
import { SYMBOL_PRODUCER_VERSION } from "../../code-review/symbols/manifest.ts"
import { grammarForPath } from "../../code-review/symbols/manifest.ts"
import type { InternalSymbolFact } from "../../code-review/symbols/worker-protocol.ts"
import { MAX_SOURCE_BYTES, SourceSizeLimitError, readSource, validSourcePath } from "../source.ts"
import type { SourceSearchInput } from "./contract.ts"
import { parseSelectedSources } from "./parser.ts"
import {
  CandidateHeap,
  MAX_FILES,
  MAX_TOTAL_SOURCE_BYTES,
  contentHash,
  fileFactID,
  type FileWork,
  type ParseState,
  type Permission,
  type Principal,
  type SourceIndexMetrics,
} from "./model.ts"
import { scanIndexedFile, type RankedCandidate } from "./indexer-scan.ts"
import { ContextSourceSearchStore, type SearchIndexMetadata } from "./store.ts"

type CoverageReason =
  "source-limit" | "byte-limit" | "permission-denied" | "unreadable-source" | "fact-limit" | null
type IndexSearchResult = {
  candidates: RankedCandidate[]
  totalCandidates: number
  selectedFiles: number
  scannedFiles: number
  omittedFiles: number
  reason: CoverageReason
  metrics: SourceIndexMetrics
}

type IndexInput = {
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
}

type IndexRun = {
  input: IndexInput
  selected: string[]
  files: string[]
  heap: CandidateHeap
  touchedFacts: Set<string>
  metrics: SourceIndexMetrics
  reason: CoverageReason
  scannedFiles: number
  omittedFiles: number
  omittedWithinLimit: number
  scannedSymbols: number
  stop: boolean
  reachedFactLimit: boolean
  indexingRssCaptured: boolean
  pending: FileWork[]
}

function createRun(input: IndexInput): IndexRun {
  const selected = [...new Set(input.files)].filter(validSourcePath)
  const files = selected.sort(
    (left, right) =>
      Number(right === input.args.query) - Number(left === input.args.query) ||
      left.localeCompare(right),
  )
  const boundedFiles = files.slice(0, MAX_FILES)
  const rss = process.memoryUsage().rss
  return {
    input,
    selected,
    files: boundedFiles,
    heap: new CandidateHeap(),
    touchedFacts: new Set(),
    metrics: {
      filesRead: 0,
      bytesRead: 0,
      cacheHits: 0,
      parsedFiles: 0,
      indexedFactBytes: 0,
      indexingElapsedMs: 0,
      indexingCpuMs: 0,
      indexingRssBeforeBytes: rss,
      indexingRssAfterBytes: rss,
    },
    reason: files.length > boundedFiles.length ? "source-limit" : null,
    scannedFiles: 0,
    omittedFiles: Math.max(0, files.length - boundedFiles.length),
    omittedWithinLimit: 0,
    scannedSymbols: 0,
    stop: false,
    reachedFactLimit: false,
    indexingRssCaptured: false,
    pending: [],
  }
}

function scanFile(run: IndexRun, file: FileWork, state: ParseState, symbolCount: number): boolean {
  const result = scanIndexedFile(
    {
      workspaceID: run.input.workspaceID,
      selectionID: run.input.selectionID,
      revision: run.input.revision,
      args: run.input.args,
      terms: run.input.terms,
      store: run.input.store,
      heap: run.heap,
    },
    file,
    state,
    symbolCount,
    run.scannedSymbols,
  )
  run.scannedSymbols += result.scannedSymbols
  if (!result.reachedFactLimit) return true
  run.stop = true
  run.reachedFactLimit = true
  return false
}

function parsedUniqueFiles(files: readonly FileWork[]): FileWork[] {
  const unique = new Map<string, FileWork>()
  for (const file of files) if (!unique.has(file.factID)) unique.set(file.factID, file)
  return [...unique.values()]
}

async function parsePendingBatch(
  run: IndexRun,
  unique: readonly FileWork[],
): Promise<Map<string, { state: ParseState; facts: InternalSymbolFact[] }>> {
  const { input, metrics } = run
  const cpuBefore = process.cpuUsage()
  const started = performance.now()
  if (!run.indexingRssCaptured) {
    metrics.indexingRssBeforeBytes = process.memoryUsage().rss
    run.indexingRssCaptured = true
  }
  const parsed = await parseSelectedSources(
    unique.map((file) => ({ path: file.path, source: file.source, indexID: file.factID })),
    input.principal.signal ?? new AbortController().signal,
  )
  const byFact = new Map(parsed.map((result) => [result.indexID, result]))
  for (const file of unique) {
    const result = byFact.get(file.factID)
    if (!result) throw new Error("Source parser omitted a selected file")
    metrics.parsedFiles++
    if (result.state === "unavailable") continue
    metrics.indexedFactBytes += input.store.writeIndex({
      factID: file.factID,
      contentHash: file.contentHash,
      producerVersion: SYMBOL_PRODUCER_VERSION,
      state: result.state,
      facts: result.facts,
    })
    run.touchedFacts.add(file.factID)
  }
  const cpu = process.cpuUsage(cpuBefore)
  metrics.indexingElapsedMs += performance.now() - started
  metrics.indexingCpuMs += (cpu.user + cpu.system) / 1_000
  metrics.indexingRssAfterBytes = process.memoryUsage().rss
  return byFact
}

function scanPendingResults(
  run: IndexRun,
  parsed: ReadonlyMap<string, { state: ParseState; facts: InternalSymbolFact[] }>,
): void {
  for (let index = 0; index < run.pending.length; index++) {
    const file = run.pending[index]!
    const result = parsed.get(file.factID)
    const scanned = result
      ? scanFile(run, file, result.state, result.state === "unavailable" ? 0 : result.facts.length)
      : false
    if (scanned) {
      run.scannedFiles++
      continue
    }
    const skipped = run.pending.length - index
    run.omittedFiles += skipped
    run.omittedWithinLimit += skipped
    break
  }
}

async function flushPending(run: IndexRun): Promise<void> {
  if (run.pending.length === 0) return
  const parsed = await parsePendingBatch(run, parsedUniqueFiles(run.pending))
  scanPendingResults(run, parsed)
  run.pending = []
}

function stopForByteLimit(run: IndexRun, remainingFiles: number): void {
  run.omittedFiles += remainingFiles
  run.omittedWithinLimit += remainingFiles
  run.reason = "byte-limit"
  run.stop = true
}

function omitSource(
  run: IndexRun,
  reason: "permission-denied" | "unreadable-source" | "byte-limit",
) {
  run.omittedFiles++
  run.omittedWithinLimit++
  run.reason ??= reason
}

function recordSourceReadFailure(
  run: IndexRun,
  error: unknown,
  remainingBytes: number,
  remainingFiles: number,
): void {
  run.input.principal.signal?.throwIfAborted()
  if (error instanceof SourceSizeLimitError && remainingBytes < MAX_SOURCE_BYTES) {
    stopForByteLimit(run, remainingFiles)
    return
  }
  omitSource(run, error instanceof SourceSizeLimitError ? "byte-limit" : "unreadable-source")
}

async function readPermittedSource(
  run: IndexRun,
  path: string,
  remainingFiles: number,
): Promise<{ source: string; remainingBytes: number } | undefined> {
  const { input } = run
  if (!(await input.allow(path, input.principal, input.root))) {
    omitSource(run, "permission-denied")
    return
  }
  const remainingBytes = MAX_TOTAL_SOURCE_BYTES - run.metrics.bytesRead
  if (remainingBytes <= 0) {
    stopForByteLimit(run, remainingFiles)
    return
  }
  try {
    return {
      source: await readSource(input.root, path, Math.min(MAX_SOURCE_BYTES, remainingBytes)),
      remainingBytes,
    }
  } catch (error) {
    recordSourceReadFailure(run, error, remainingBytes, remainingFiles)
    return
  }
}

async function readSelectedFile(
  run: IndexRun,
  path: string,
  remainingFiles: number,
): Promise<FileWork | undefined> {
  const read = await readPermittedSource(run, path, remainingFiles)
  if (!read) return
  const { source } = read
  run.metrics.filesRead++
  const bytes = Buffer.byteLength(source, "utf8")
  run.metrics.bytesRead += bytes
  if (bytes <= read.remainingBytes) {
    const hash = contentHash(source)
    return { path, source, contentHash: hash, factID: fileFactID(hash, path) }
  }
  stopForByteLimit(run, remainingFiles)
}

async function processFile(run: IndexRun, file: FileWork): Promise<void> {
  const { input } = run
  const metadata = input.store.index(file.factID)
  if (isCurrentIndex(metadata, file)) {
    run.metrics.cacheHits++
    run.touchedFacts.add(file.factID)
    if (scanFile(run, file, metadata.state, metadata.symbol_count)) run.scannedFiles++
    else {
      run.omittedFiles++
      run.omittedWithinLimit++
    }
    return
  }
  if (!grammarForPath(file.path)) {
    input.store.writeIndex({
      factID: file.factID,
      contentHash: file.contentHash,
      producerVersion: SYMBOL_PRODUCER_VERSION,
      state: "no-grammar",
      facts: [],
    })
    run.touchedFacts.add(file.factID)
    if (scanFile(run, file, "no-grammar", 0)) run.scannedFiles++
    else {
      run.omittedFiles++
      run.omittedWithinLimit++
    }
    return
  }
  run.pending.push(file)
  if (run.pending.length >= 16) await flushPending(run)
}

function isCurrentIndex(
  metadata: SearchIndexMetadata | undefined,
  file: FileWork,
): metadata is SearchIndexMetadata {
  return (
    metadata?.content_hash === file.contentHash &&
    metadata.producer_version === SYMBOL_PRODUCER_VERSION
  )
}

async function runFiles(run: IndexRun): Promise<void> {
  for (let index = 0; index < run.files.length; index++) {
    run.input.principal.signal?.throwIfAborted()
    if (run.stop) break
    const file = await readSelectedFile(run, run.files[index]!, run.files.length - index)
    if (file) await processFile(run, file)
  }
  await flushPending(run)
}

function finish(run: IndexRun): IndexSearchResult {
  if (run.reachedFactLimit) {
    run.reason = "fact-limit"
    run.omittedFiles += Math.max(0, run.files.length - run.scannedFiles - run.omittedWithinLimit)
  }
  return {
    candidates: run.heap.sorted(),
    totalCandidates: run.heap.total,
    selectedFiles: run.selected.length,
    scannedFiles: run.scannedFiles,
    omittedFiles: run.omittedFiles,
    reason: run.reason,
    metrics: run.metrics,
  }
}

export async function indexSelectedSources(input: IndexInput): Promise<IndexSearchResult> {
  const run = createRun(input)
  try {
    await runFiles(run)
  } finally {
    input.store.touchMany(run.touchedFacts)
  }
  return finish(run)
}
