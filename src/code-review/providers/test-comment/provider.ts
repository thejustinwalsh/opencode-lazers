import { Buffer } from "node:buffer"
import { z } from "zod"
import {
  TEST_COMMENT_MAX_READS,
  TEST_COMMENT_MAX_TOTAL_SOURCE_BYTES,
  TEST_COMMENT_PROVIDER_VERSION,
  TEST_COMMENT_TOOL,
  TestCommentInputSchema,
  TestCommentResultSchema,
  sourcePairIdentityKey,
  type PinnedBoundedReader,
  type TestCommentCoverageGap,
  type TestCommentFact,
  type TestCommentInput,
  type TestCommentSourcePair,
  type TestCommentSourceIdentity,
} from "./contract.ts"
import { assertionFacts } from "./assertion-facts.ts"
import { observeChangedComments } from "./comments.ts"
import { hashText, makeFact, provenance, sourceLocation } from "./facts.ts"
import { pairedTestFacts } from "./paired-test.ts"
import {
  parsePinnedSource,
  pinnedSourceKey,
  readPinnedText,
  type ParsedPinnedSource,
  type PinnedTextSource,
} from "./source.ts"
import { SYMBOL_PARSER_VERSION } from "../../symbols/manifest.ts"

const MAX_FACTS = 10_000
const PRODUCER_VERSION = `${TEST_COMMENT_TOOL}@${TEST_COMMENT_PROVIDER_VERSION};${SYMBOL_PARSER_VERSION}`

function comparisonContext(source: TestCommentSourceIdentity): string {
  return JSON.stringify([
    source.version,
    source.projectID,
    source.taskID,
    source.planID,
    source.attemptID,
    source.comparisonID,
    source.mode,
  ])
}

function validatePair(
  pair: TestCommentSourcePair,
  comparisonID: string,
  expectedContext: { value?: string },
): void {
  for (const [side, source] of [
    ["base", pair.base],
    ["head", pair.head],
  ] as const) {
    if (!source) continue
    if (source.side !== side) throw new Error(`Pinned ${side} source has the wrong side identity`)
    if (source.comparisonID !== comparisonID)
      throw new Error("Pinned source belongs to another comparison")
    const context = comparisonContext(source)
    if (expectedContext.value && expectedContext.value !== context)
      throw new Error("Pinned sources belong to different task comparisons")
    expectedContext.value = context
  }
}

function refsInPair(pair: TestCommentSourcePair): TestCommentSourceIdentity[] {
  return [pair.base, pair.head].filter(
    (source): source is TestCommentSourceIdentity => source !== null,
  )
}

function normalizePairs(pairs: readonly TestCommentSourcePair[]): TestCommentSourcePair[] {
  const unique = new Map<string, TestCommentSourcePair>()
  for (const pair of pairs) unique.set(sourcePairIdentityKey(pair), pair)
  return [...unique.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, pair]) => pair)
}

function normalizeTestPairs(input: TestCommentInput["pairedTests"]) {
  const unique = new Map<string, TestCommentInput["pairedTests"][number]>()
  for (const pair of input) {
    const key = `${sourcePairIdentityKey(pair.source)}\n${sourcePairIdentityKey(pair.test)}`
    unique.set(key, pair)
  }
  return [...unique.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, pair]) => pair)
}

function addGap(gaps: Map<string, TestCommentCoverageGap>, gap: TestCommentCoverageGap): void {
  const key = `${gap.side ?? "-"}\n${gap.path ?? "-"}\n${gap.reason}`
  gaps.set(key, gap)
}

function commentsForPair(
  pair: TestCommentSourcePair,
  parsed: ReadonlyMap<string, ParsedPinnedSource>,
): { head: ParsedPinnedSource; analysis: ReturnType<typeof observeChangedComments> } | undefined {
  if (!pair.head) return undefined
  const head = parsed.get(pinnedSourceKey(pair.head))
  const base = pair.base ? parsed.get(pinnedSourceKey(pair.base)) : undefined
  if (!head || (pair.base && !base)) return undefined
  return {
    head,
    analysis: observeChangedComments(
      base?.lexed.comments ?? [],
      head.lexed.comments,
      head.lexed.tokens,
      head.text,
    ),
  }
}

function commentObservationFact(
  head: ParsedPinnedSource,
  observation: ReturnType<typeof observeChangedComments>["observations"][number],
): TestCommentFact {
  return makeFact({
    kind: "comment-observation",
    rule: observation.rule,
    subject: sourceLocation(head, observation.span),
    related: observation.related ? [sourceLocation(head, observation.related)] : [],
    provenance: provenance(head),
    data: {
      commentKind: observation.commentKind,
      ...(observation.targetName ? { targetName: observation.targetName } : {}),
      ...(observation.statementCount ? { statementCount: observation.statementCount } : {}),
    },
  })
}

function commentFactsForPair(
  pair: TestCommentSourcePair,
  parsed: ReadonlyMap<string, ParsedPinnedSource>,
): { facts: TestCommentFact[]; gaps: TestCommentCoverageGap[] } {
  const result = commentsForPair(pair, parsed)
  if (!result) return { facts: [], gaps: [] }
  if (result.analysis.exceededLimit) {
    return {
      facts: [],
      gaps: [{ side: null, path: result.head.identity.path, reason: "analysis-limit-exceeded" }],
    }
  }
  return {
    facts: result.analysis.observations.map((observation) =>
      commentObservationFact(result.head, observation),
    ),
    gaps: [],
  }
}

function commentFacts(
  pairs: readonly TestCommentSourcePair[],
  parsed: ReadonlyMap<string, ParsedPinnedSource>,
): { facts: TestCommentFact[]; gaps: TestCommentCoverageGap[] } {
  const facts: TestCommentFact[] = []
  const gaps: TestCommentCoverageGap[] = []
  for (const pair of pairs) {
    const result = commentFactsForPair(pair, parsed)
    facts.push(...result.facts)
    gaps.push(...result.gaps)
  }
  return { facts, gaps }
}

function assertionResults(
  pairs: readonly TestCommentSourcePair[],
  parsed: ReadonlyMap<string, ParsedPinnedSource>,
): { facts: TestCommentFact[]; gaps: TestCommentCoverageGap[] } {
  const facts: TestCommentFact[] = []
  const gaps: TestCommentCoverageGap[] = []
  for (const pair of pairs) {
    if (!pair.base || !pair.head) continue
    const base = parsed.get(pinnedSourceKey(pair.base))
    const head = parsed.get(pinnedSourceKey(pair.head))
    if (!base || !head) continue
    const result = assertionFacts(base, head)
    facts.push(...result.facts)
    gaps.push(...result.gaps)
  }
  return { facts, gaps }
}

function sortFacts(facts: readonly TestCommentFact[]): TestCommentFact[] {
  const unique = new Map(facts.map((fact) => [fact.id, fact]))
  return [...unique.values()].sort((left, right) =>
    [
      left.subject.side,
      left.subject.path,
      left.subject.range.startLine,
      left.subject.range.startCol,
      left.rule,
      left.id,
    ]
      .join("\n")
      .localeCompare(
        [
          right.subject.side,
          right.subject.path,
          right.subject.range.startLine,
          right.subject.range.startCol,
          right.rule,
          right.id,
        ].join("\n"),
      ),
  )
}

function refSort(left: TestCommentSourceIdentity, right: TestCommentSourceIdentity): number {
  return (
    left.side.localeCompare(right.side) ||
    left.path.localeCompare(right.path) ||
    left.revision.localeCompare(right.revision) ||
    pinnedSourceKey(left).localeCompare(pinnedSourceKey(right))
  )
}

type SourceSelection = {
  files: TestCommentSourcePair[]
  pairedTests: TestCommentInput["pairedTests"]
  analysisPairs: TestCommentSourcePair[]
  refs: TestCommentSourceIdentity[]
}

function normalizeSelection(input: TestCommentInput, comparisonID: string): SourceSelection {
  const files = normalizePairs(input.files)
  const pairedTests = normalizeTestPairs(input.pairedTests)
  const expectedContext: { value?: string } = {}
  for (const pair of files) validatePair(pair, comparisonID, expectedContext)
  for (const pair of pairedTests) {
    validatePair(pair.source, comparisonID, expectedContext)
    validatePair(pair.test, comparisonID, expectedContext)
  }
  const analysisPairs = normalizePairs([...files, ...pairedTests.map((pair) => pair.test)])
  const refsByKey = new Map<string, TestCommentSourceIdentity>()
  for (const pair of [...analysisPairs, ...pairedTests.map((pair) => pair.source)]) {
    for (const source of refsInPair(pair)) refsByKey.set(pinnedSourceKey(source), source)
  }
  return {
    files,
    pairedTests,
    analysisPairs,
    refs: [...refsByKey.values()].sort(refSort),
  }
}

async function readSources(
  refs: readonly TestCommentSourceIdentity[],
  reader: PinnedBoundedReader,
  signal: AbortSignal,
): Promise<{ sources: Map<string, PinnedTextSource>; gaps: Map<string, TestCommentCoverageGap> }> {
  const gaps = new Map<string, TestCommentCoverageGap>()
  const sources = new Map<string, PinnedTextSource>()
  let totalBytes = 0
  for (const [index, source] of refs.entries()) {
    signal.throwIfAborted()
    if (index >= TEST_COMMENT_MAX_READS) {
      addGap(gaps, {
        side: source.side,
        path: source.path,
        reason: "analysis-limit-exceeded",
      })
      continue
    }
    const loaded = await readPinnedText(source, reader, signal)
    if (loaded.status === "gap") {
      addGap(gaps, loaded.gap)
      continue
    }
    const bytes = Buffer.byteLength(loaded.source.text, "utf8")
    if (totalBytes + bytes > TEST_COMMENT_MAX_TOTAL_SOURCE_BYTES) {
      addGap(gaps, {
        side: source.side,
        path: source.path,
        reason: "source-limit-exceeded",
      })
      continue
    }
    totalBytes += bytes
    sources.set(pinnedSourceKey(source), loaded.source)
  }
  return { sources, gaps }
}

async function parseSources(
  pairs: readonly TestCommentSourcePair[],
  sources: ReadonlyMap<string, PinnedTextSource>,
  gaps: Map<string, TestCommentCoverageGap>,
  signal: AbortSignal,
): Promise<Map<string, ParsedPinnedSource>> {
  const parsed = new Map<string, ParsedPinnedSource>()
  for (const pair of pairs) {
    for (const source of refsInPair(pair)) {
      const key = pinnedSourceKey(source)
      if (!sources.has(key) || parsed.has(key)) continue
      const result = await parsePinnedSource(sources.get(key)!, signal)
      if (result.status === "gap") addGap(gaps, result.gap)
      else parsed.set(key, result.source)
    }
  }
  return parsed
}

function collectFacts(
  selection: SourceSelection,
  sources: ReadonlyMap<string, PinnedTextSource>,
  parsed: ReadonlyMap<string, ParsedPinnedSource>,
  gaps: Map<string, TestCommentCoverageGap>,
): TestCommentFact[] {
  const assertionResult = assertionResults(selection.analysisPairs, parsed)
  const commentResult = commentFacts(selection.analysisPairs, parsed)
  const facts = [
    ...pairedTestFacts(selection.pairedTests, sources),
    ...assertionResult.facts,
    ...commentResult.facts,
  ]
  for (const gap of assertionResult.gaps) addGap(gaps, gap)
  for (const gap of commentResult.gaps) addGap(gaps, gap)
  const orderedFacts = sortFacts(facts)
  if (orderedFacts.length > MAX_FACTS) {
    addGap(gaps, { side: null, path: null, reason: "analysis-limit-exceeded" })
    orderedFacts.splice(MAX_FACTS)
  }
  return orderedFacts
}

function coverageFor(
  gaps: Map<string, TestCommentCoverageGap>,
  requestedSources: number,
  readSources: number,
  parsedSources: number,
) {
  const maxGaps = TEST_COMMENT_MAX_READS * 3
  if (gaps.size > maxGaps)
    addGap(gaps, { side: null, path: null, reason: "analysis-limit-exceeded" })
  const orderedGaps = [...gaps.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .slice(0, maxGaps)
    .map(([, gap]) => gap)
  return {
    status: orderedGaps.length === 0 ? "complete" : readSources === 0 ? "unavailable" : "partial",
    requestedSources,
    readSources,
    parsedSources,
    gaps: orderedGaps,
  } as const
}

function resultIdentity(
  comparisonID: string,
  files: readonly TestCommentSourcePair[],
  pairedTests: TestCommentInput["pairedTests"],
  refs: readonly TestCommentSourceIdentity[],
  sources: ReadonlyMap<string, PinnedTextSource>,
  facts: readonly TestCommentFact[],
  coverage: ReturnType<typeof coverageFor>,
): string {
  return hashText(
    JSON.stringify({
      comparisonID,
      producerVersion: PRODUCER_VERSION,
      files: files.map(sourcePairIdentityKey),
      pairedTests: pairedTests.map(
        (pair) => `${sourcePairIdentityKey(pair.source)}\n${sourcePairIdentityKey(pair.test)}`,
      ),
      sources: refs.map((source) => [
        pinnedSourceKey(source),
        sources.get(pinnedSourceKey(source))?.sourceHash ?? null,
      ]),
      facts: facts.map((fact) => fact.id),
      coverage,
    }),
  )
}

export async function analyzeTestCommentFacts(
  input: TestCommentInput,
  reader: PinnedBoundedReader,
  signal: AbortSignal,
): Promise<z.infer<typeof TestCommentResultSchema>> {
  const normalized = TestCommentInputSchema.parse(input)
  const selection = normalizeSelection(normalized, normalized.comparisonID)
  const loaded = await readSources(selection.refs, reader, signal)
  if (selection.files.length === 0 && selection.pairedTests.length === 0)
    addGap(loaded.gaps, { side: null, path: null, reason: "empty-selection" })
  const parsed = await parseSources(selection.analysisPairs, loaded.sources, loaded.gaps, signal)
  const orderedFacts = collectFacts(selection, loaded.sources, parsed, loaded.gaps)
  const coverage = coverageFor(loaded.gaps, selection.refs.length, loaded.sources.size, parsed.size)
  const resultID = resultIdentity(
    normalized.comparisonID,
    selection.files,
    selection.pairedTests,
    selection.refs,
    loaded.sources,
    orderedFacts,
    coverage,
  )
  return TestCommentResultSchema.parse({
    comparisonID: normalized.comparisonID,
    producerVersion: PRODUCER_VERSION,
    resultID,
    facts: orderedFacts,
    coverage,
  })
}
