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

function commentFacts(
  pairs: readonly TestCommentSourcePair[],
  parsed: ReadonlyMap<string, ParsedPinnedSource>,
): { facts: TestCommentFact[]; gaps: TestCommentCoverageGap[] } {
  const facts: TestCommentFact[] = []
  const gaps: TestCommentCoverageGap[] = []
  for (const pair of pairs) {
    if (!pair.head) continue
    const head = parsed.get(pinnedSourceKey(pair.head))
    const base = pair.base ? parsed.get(pinnedSourceKey(pair.base)) : undefined
    if (!head || (pair.base && !base)) continue
    const analysis = observeChangedComments(
      base?.lexed.comments ?? [],
      head.lexed.comments,
      head.lexed.tokens,
      head.text,
    )
    if (analysis.exceededLimit) {
      gaps.push({
        side: null,
        path: head.identity.path,
        reason: "analysis-limit-exceeded",
      })
      continue
    }
    for (const observation of analysis.observations) {
      const related = observation.related ? [sourceLocation(head, observation.related)] : []
      facts.push(
        makeFact({
          kind: "comment-observation",
          rule: observation.rule,
          subject: sourceLocation(head, observation.span),
          related,
          provenance: provenance(head),
          data: {
            commentKind: observation.commentKind,
            ...(observation.targetName ? { targetName: observation.targetName } : {}),
            ...(observation.statementCount ? { statementCount: observation.statementCount } : {}),
          },
        }),
      )
    }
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

export async function analyzeTestCommentFacts(
  input: TestCommentInput,
  reader: PinnedBoundedReader,
  signal: AbortSignal,
): Promise<z.infer<typeof TestCommentResultSchema>> {
  const normalized = TestCommentInputSchema.parse(input)
  const expectedContext: { value?: string } = {}
  const files = normalizePairs(normalized.files)
  const pairedTests = normalizeTestPairs(normalized.pairedTests)
  for (const pair of files) validatePair(pair, normalized.comparisonID, expectedContext)
  for (const pair of pairedTests) {
    validatePair(pair.source, normalized.comparisonID, expectedContext)
    validatePair(pair.test, normalized.comparisonID, expectedContext)
  }

  const analysisPairs = normalizePairs([...files, ...pairedTests.map((pair) => pair.test)])
  const allPairs = [...analysisPairs, ...pairedTests.map((pair) => pair.source)]
  const refsByKey = new Map<string, TestCommentSourceIdentity>()
  for (const pair of allPairs) {
    for (const source of refsInPair(pair)) refsByKey.set(pinnedSourceKey(source), source)
  }
  const refs = [...refsByKey.values()].sort(refSort)
  const gaps = new Map<string, TestCommentCoverageGap>()
  if (files.length === 0 && pairedTests.length === 0)
    addGap(gaps, { side: null, path: null, reason: "empty-selection" })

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

  const parsed = new Map<string, ParsedPinnedSource>()
  for (const pair of analysisPairs) {
    for (const source of refsInPair(pair)) {
      const key = pinnedSourceKey(source)
      if (!sources.has(key) || parsed.has(key)) continue
      const result = await parsePinnedSource(sources.get(key)!, signal)
      if (result.status === "gap") addGap(gaps, result.gap)
      else parsed.set(key, result.source)
    }
  }

  const assertionResult = assertionResults(analysisPairs, parsed)
  const commentResult = commentFacts(analysisPairs, parsed)
  const facts = [
    ...pairedTestFacts(pairedTests, sources),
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
  const maxGaps = TEST_COMMENT_MAX_READS * 3
  if (gaps.size > maxGaps)
    addGap(gaps, { side: null, path: null, reason: "analysis-limit-exceeded" })
  const orderedGaps = [...gaps.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .slice(0, maxGaps)
    .map(([, gap]) => gap)
  const readSources = sources.size
  const coverage = {
    status: orderedGaps.length === 0 ? "complete" : readSources === 0 ? "unavailable" : "partial",
    requestedSources: refs.length,
    readSources,
    parsedSources: parsed.size,
    gaps: orderedGaps,
  } as const
  const resultID = hashText(
    JSON.stringify({
      comparisonID: normalized.comparisonID,
      producerVersion: PRODUCER_VERSION,
      files: files.map(sourcePairIdentityKey),
      pairedTests: pairedTests.map(
        (pair) => `${sourcePairIdentityKey(pair.source)}\n${sourcePairIdentityKey(pair.test)}`,
      ),
      sources: refs.map((source) => [
        pinnedSourceKey(source),
        sources.get(pinnedSourceKey(source))?.sourceHash ?? null,
      ]),
      facts: orderedFacts.map((fact) => fact.id),
      coverage,
    }),
  )
  return TestCommentResultSchema.parse({
    comparisonID: normalized.comparisonID,
    producerVersion: PRODUCER_VERSION,
    resultID,
    facts: orderedFacts,
    coverage,
  })
}
