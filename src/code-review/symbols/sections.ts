import { fingerprint } from "../../identity.ts"
import type { StructuralDiff } from "../structural/contract.ts"
import {
  CodeReviewSectionSchema,
  type CodeReviewRange,
  type CodeReviewSection,
  type CodeReviewSymbol,
} from "./contract.ts"
import { crossFileMoves, type CrossFileCandidatePair } from "./cross-file-moves.ts"
import { childrenOf, matchOccurrences, takeRenamedPairs, type ExactPairs } from "./pairing.ts"
import type { InternalSymbolFact } from "./worker-protocol.ts"

type Side = "base" | "head"
type Change = Extract<CodeReviewSection, { kind: "symbol" }>["change"]

type Mark = { line: number; start: number; end: number }
type SideFacts = {
  path: string | null
  text: string | null
  facts: readonly InternalSymbolFact[]
}

const rangeContains = (range: CodeReviewRange, line: number, column: number) =>
  (line > range.startLine || (line === range.startLine && column >= range.startCol)) &&
  (line < range.endLine || (line === range.endLine && column < range.endCol))

function marksOf(diff: StructuralDiff, side: Side, text: string | null): Mark[] {
  const lines = text?.split("\n") ?? []
  const marks: Mark[] = []
  for (const row of diff.hunks.flat()) {
    marks.push(...rowMarks(row, side, lines))
  }
  return marks
}

function rowMarks(
  row: StructuralDiff["hunks"][number][number],
  side: Side,
  lines: readonly string[],
): Mark[] {
  const value = row[side]
  if (!value) return []
  if (value.tokens.length > 0)
    return value.tokens.map((token) => ({ line: value.line, start: token.start, end: token.end }))
  if (row.base && row.head) return []
  const line = lines[value.line - 1] ?? ""
  const start = line.length - line.trimStart().length
  const end = line.trimEnd().length
  return end > start ? [{ line: value.line, start, end }] : []
}

function ownerByMark(
  marks: readonly Mark[],
  facts: readonly InternalSymbolFact[],
): { owned: Map<string, Set<number>>; outside: Mark[] } {
  const owned = new Map<string, Set<number>>()
  const outside: Mark[] = []
  for (const mark of marks) {
    const owner = facts.findLast((fact) => rangeContains(fact.symbol.range, mark.line, mark.start))
    if (!owner) {
      outside.push(mark)
      continue
    }
    const lines = owned.get(owner.symbol.id) ?? new Set<number>()
    lines.add(mark.line)
    owned.set(owner.symbol.id, lines)
  }
  return { owned, outside }
}

function lineSpan(range: CodeReviewRange): number {
  return Math.max(1, range.endLine - range.startLine + Number(range.endCol > 0))
}

function countFor(owner: InternalSymbolFact | undefined, marks: Map<string, Set<number>>): number {
  if (!owner) return 0
  return marks.get(owner.symbol.id)?.size ?? 0
}

function evidence(symbol: CodeReviewSymbol | undefined) {
  return symbol
    ? {
        id: symbol.id,
        name: symbol.name,
        qualifiedName: symbol.qualifiedName,
        kind: symbol.kind,
        signature: symbol.signature,
        contentHash: symbol.contentHash,
        textHash: symbol.textHash,
      }
    : null
}

function classification(base: InternalSymbolFact, head: InternalSymbolFact): Change | undefined {
  if (base.ownHash !== head.ownHash)
    return base.signatureHash !== head.signatureHash ? "sig" : "body"
  if (base.ownTextHash !== head.ownTextHash) return "format"
  return undefined
}

/** Indices outside a longest increasing subsequence are the fewest sibling pairs that moved. */
function movedPairIndices(sequence: readonly number[]): Set<number> {
  const previous: number[] = []
  const tails: number[] = []
  sequence.forEach((value, index) => {
    let low = 0
    let high = tails.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (sequence[tails[middle] as number]! < value) low = middle + 1
      else high = middle
    }
    previous[index] = low > 0 ? tails[low - 1]! : -1
    tails[low] = index
  })
  const kept = new Set<number>()
  for (let index = tails.at(-1) ?? -1; index >= 0; index = previous[index]!) kept.add(index)
  return new Set(sequence.map((_, index) => index).filter((index) => !kept.has(index)))
}

function sectionFor(input: {
  sectionsID: string
  producerVersion: string
  basePath: string | null
  headPath: string | null
  base?: InternalSymbolFact
  head?: InternalSymbolFact
  change: Change
  additions: number
  deletions: number
}) {
  const { base, head } = input
  const identity = symbolIdentity(input)
  const selected = head?.symbol ?? base?.symbol
  const baseSide = symbolSide(base, input.basePath)
  const headSide = symbolSide(head, input.headPath)
  return CodeReviewSectionSchema.parse({
    kind: "symbol",
    id: fingerprint({ sectionsID: input.sectionsID, identity }),
    name: selected?.name ?? "<redacted-name>",
    symbolKind: selected?.kind ?? "function",
    change: input.change,
    identity,
    basePath: baseSide.path,
    headPath: headSide.path,
    baseRange: baseSide.range,
    headRange: headSide.range,
    baseSymbol: baseSide.symbol,
    headSymbol: headSide.symbol,
    identical: identicalSymbols(base, head),
    additions: input.additions,
    deletions: input.deletions,
  })
}

function symbolIdentity(input: {
  producerVersion: string
  basePath: string | null
  headPath: string | null
  base?: InternalSymbolFact
  head?: InternalSymbolFact
}): string {
  return fingerprint({
    producerVersion: input.producerVersion,
    base: sideIdentity(input.base, input.basePath),
    head: sideIdentity(input.head, input.headPath),
  })
}

function sideIdentity(fact: InternalSymbolFact | undefined, path: string | null) {
  return fact ? { id: fact.symbol.id, path, textHash: fact.symbol.textHash } : null
}

function symbolSide(fact: InternalSymbolFact | undefined, path: string | null) {
  return {
    path: fact ? path : null,
    range: fact?.symbol.range ?? null,
    symbol: evidence(fact?.symbol),
  }
}

function identicalSymbols(
  base: InternalSymbolFact | undefined,
  head: InternalSymbolFact | undefined,
): boolean {
  return base !== undefined && head !== undefined && base.symbol.textHash === head.symbol.textHash
}

type CrossFileMove = ReturnType<typeof crossFileMoves>[number]

/** Pair local declarations and replace unmatched move endpoints with one move section. */
function mergeCrossFileMoves(
  local: readonly CodeReviewSection[],
  moves: readonly CrossFileMove[],
  sectionsID: string,
  producerVersion: string,
  onlyHeadPath?: string | null,
): CodeReviewSection[] {
  const movedBases = new Set(moves.map((move) => `${move.basePath}\0${move.base.symbol.id}`))
  const movedHeads = new Set(moves.map((move) => `${move.headPath}\0${move.head.symbol.id}`))
  const sections = local.filter((section) => {
    if (section.kind !== "symbol") return true
    if (section.change === "removed" && section.baseSymbol && section.basePath)
      return !movedBases.has(`${section.basePath}\0${section.baseSymbol.id}`)
    if (section.change === "new" && section.headSymbol && section.headPath)
      return !movedHeads.has(`${section.headPath}\0${section.headSymbol.id}`)
    return true
  })
  for (const move of moves) {
    if (onlyHeadPath !== undefined && move.headPath !== onlyHeadPath) continue
    sections.push(
      sectionFor({
        sectionsID,
        producerVersion,
        basePath: move.basePath,
        headPath: move.headPath,
        base: move.base,
        head: move.head,
        change: "moved",
        additions: 0,
        deletions: 0,
      }),
    )
  }
  return sections
}

type PairContext = {
  sectionsID: string
  producerVersion: string
  base: SideFacts
  head: SideFacts
  baseMarks: Map<string, Set<number>>
  headMarks: Map<string, Set<number>>
  baseChildren: ReturnType<typeof childrenOf>
  headChildren: ReturnType<typeof childrenOf>
  includeUnmatched: boolean
  output: CodeReviewSection[]
}

function pairOne(
  context: PairContext,
  base: InternalSymbolFact,
  head: InternalSymbolFact,
  change?: Change,
) {
  if (!change) return
  const additions = change === "moved" ? 0 : countFor(head, context.headMarks)
  const deletions = change === "moved" ? 0 : countFor(base, context.baseMarks)
  context.output.push(
    sectionFor({
      sectionsID: context.sectionsID,
      producerVersion: context.producerVersion,
      basePath: context.base.path,
      headPath: context.head.path,
      base,
      head,
      change,
      additions,
      deletions,
    }),
  )
}

function processExactPairs(
  context: PairContext,
  bases: readonly InternalSymbolFact[],
  pairs: ExactPairs["exact"],
  parentBase?: InternalSymbolFact,
  parentHead?: InternalSymbolFact,
) {
  const baseOrder = new Map(bases.map((base, index) => [base, index]))
  const movedPairs = movedPairIndices(pairs.map(([base]) => baseOrder.get(base)!))
  for (const [index, [base, head]] of pairs.entries()) {
    let change = classification(base, head)
    if (!change && !parentBase && !parentHead && context.base.path !== context.head.path)
      change = "moved"
    if (!change && movedPairs.has(index)) change = "moved"
    pairOne(context, base, head, change)
    visitPairs(context, context.baseChildren(base), context.headChildren(head), base, head)
  }
}

function processRenames(context: PairContext, matched: ExactPairs) {
  for (const [base, head] of takeRenamedPairs(matched)) {
    pairOne(context, base, head, "renamed")
    visitPairs(context, context.baseChildren(base), context.headChildren(head), base, head)
  }
}

function processUnmatched(context: PairContext, matched: ExactPairs) {
  if (!context.includeUnmatched) return
  for (const head of matched.remainingHeads) {
    context.output.push(
      sectionFor({
        sectionsID: context.sectionsID,
        producerVersion: context.producerVersion,
        basePath: context.base.path,
        headPath: context.head.path,
        head,
        change: "new",
        additions: countFor(head, context.headMarks) || lineSpan(head.symbol.range),
        deletions: 0,
      }),
    )
  }
  for (const base of matched.remainingBases) {
    context.output.push(
      sectionFor({
        sectionsID: context.sectionsID,
        producerVersion: context.producerVersion,
        basePath: context.base.path,
        headPath: context.head.path,
        base,
        change: "removed",
        additions: 0,
        deletions: countFor(base, context.baseMarks) || lineSpan(base.symbol.range),
      }),
    )
  }
}

function visitPairs(
  context: PairContext,
  bases: readonly InternalSymbolFact[],
  heads: readonly InternalSymbolFact[],
  parentBase?: InternalSymbolFact,
  parentHead?: InternalSymbolFact,
) {
  const matched = matchOccurrences(
    bases,
    heads,
    parentBase !== undefined && parentHead !== undefined,
  )
  processExactPairs(context, bases, matched.exact, parentBase, parentHead)
  processRenames(context, matched)
  processUnmatched(context, matched)
}

function pairFacts(input: Omit<PairContext, "baseChildren" | "headChildren" | "output">) {
  const context: PairContext = {
    ...input,
    baseChildren: childrenOf(input.base.facts),
    headChildren: childrenOf(input.head.facts),
    output: [],
  }
  visitPairs(context, context.baseChildren(undefined), context.headChildren(undefined))
  return context.output
}

type OutsideRow = {
  ordinal: number
  base: Mark[]
  head: Mark[]
}

function outsideSections(input: {
  sectionsID: string
  diff: StructuralDiff
  base: SideFacts
  head: SideFacts
  baseOutside: readonly Mark[]
  headOutside: readonly Mark[]
}): CodeReviewSection[] {
  const baseOrdinal = new Map<number, number>()
  const headOrdinal = new Map<number, number>()
  input.diff.alignedLines.forEach(([base, head], ordinal) => {
    if (base !== null) baseOrdinal.set(base, ordinal)
    if (head !== null) headOrdinal.set(head, ordinal)
  })
  const rows = new Map<number, OutsideRow>()
  const add = (side: Side, marks: readonly Mark[]) => {
    const byLine = side === "base" ? baseOrdinal : headOrdinal
    for (const mark of marks) {
      const ordinal = byLine.get(mark.line)
      if (ordinal === undefined) continue
      const row = rows.get(ordinal) ?? { ordinal, base: [], head: [] }
      row[side].push(mark)
      rows.set(ordinal, row)
    }
  }
  add("base", input.baseOutside)
  add("head", input.headOutside)

  const sorted = [...rows.values()].sort((left, right) => left.ordinal - right.ordinal)
  const groups: OutsideRow[][] = []
  for (const row of sorted) {
    const current = groups.at(-1)
    if (!current || row.ordinal > current.at(-1)!.ordinal + 1) groups.push([row])
    else current.push(row)
  }
  return groups.map((group) => {
    const baseMarks = group.flatMap((row) => row.base)
    const headMarks = group.flatMap((row) => row.head)
    const range = (marks: readonly Mark[]): CodeReviewRange | null => {
      if (marks.length === 0) return null
      const firstLine = Math.min(...marks.map((mark) => mark.line))
      const lastLine = Math.max(...marks.map((mark) => mark.line))
      return {
        startLine: firstLine,
        startCol: Math.min(
          ...marks.filter((mark) => mark.line === firstLine).map((mark) => mark.start),
        ),
        endLine: lastLine,
        endCol: Math.max(...marks.filter((mark) => mark.line === lastLine).map((mark) => mark.end)),
      }
    }
    const baseRange = range(baseMarks)
    const headRange = range(headMarks)
    const identity = fingerprint({
      sectionsID: input.sectionsID,
      basePath: baseMarks.length > 0 ? input.base.path : null,
      headPath: headMarks.length > 0 ? input.head.path : null,
      baseRange,
      headRange,
    })
    return CodeReviewSectionSchema.parse({
      kind: "outside",
      id: identity,
      basePath: baseMarks.length > 0 ? input.base.path : null,
      headPath: headMarks.length > 0 ? input.head.path : null,
      baseRange,
      headRange,
      additions: new Set(headMarks.map((mark) => mark.line)).size,
      deletions: new Set(baseMarks.map((mark) => mark.line)).size,
    })
  })
}

/** Classify only a pinned parsed pair and its Difftastic changed tokens. */
export function deriveChangedSections(input: {
  sectionsID: string
  producerVersion: string
  diff: StructuralDiff
  base: SideFacts
  head: SideFacts
  crossFileCandidates?: readonly CrossFileCandidatePair[]
  crossFileCoverageComplete?: boolean
}): CodeReviewSection[] {
  if (input.diff.engine !== "difftastic") return []
  const crossFileCoverageComplete = input.crossFileCoverageComplete !== false
  const baseMarks = marksOf(input.diff, "base", input.base.text)
  const headMarks = marksOf(input.diff, "head", input.head.text)
  const baseOwned = ownerByMark(baseMarks, input.base.facts)
  const headOwned = ownerByMark(headMarks, input.head.facts)
  const localSymbols = pairFacts({
    sectionsID: input.sectionsID,
    producerVersion: input.producerVersion,
    base: input.base,
    head: input.head,
    baseMarks: baseOwned.owned,
    headMarks: headOwned.owned,
    includeUnmatched: crossFileCoverageComplete,
  })
  const moves = crossFileCoverageComplete ? crossFileMoves(input.crossFileCandidates ?? []) : []
  const symbols = mergeCrossFileMoves(
    localSymbols,
    moves,
    input.sectionsID,
    input.producerVersion,
    input.head.path,
  )
  const outside = outsideSections({
    sectionsID: input.sectionsID,
    diff: input.diff,
    base: input.base,
    head: input.head,
    baseOutside: baseOwned.outside,
    headOutside: headOwned.outside,
  })
  return [...symbols, ...outside].sort((left, right) => {
    const leftRange = left.headRange ?? left.baseRange
    const rightRange = right.headRange ?? right.baseRange
    return (
      (leftRange?.startLine ?? 0) - (rightRange?.startLine ?? 0) || left.id.localeCompare(right.id)
    )
  })
}

/**
 * Classify declarations from pinned source pairs without loading a textual diff.
 * This is the semantic-only path used by the Rune impact view. It deliberately
 * reports declaration facts and cross-file moves only. Line hunks and outside-
 * symbol changes belong to the host diff viewer and are not inferred here.
 */
export function deriveSemanticSections(input: {
  sectionsID: string
  producerVersion: string
  crossFileCandidates: readonly CrossFileCandidatePair[]
  crossFileCoverageComplete: boolean
}): CodeReviewSection[] {
  const local = input.crossFileCandidates.flatMap((pair) =>
    pairFacts({
      sectionsID: input.sectionsID,
      producerVersion: input.producerVersion,
      base: { ...pair.base, text: null },
      head: { ...pair.head, text: null },
      baseMarks: new Map(),
      headMarks: new Map(),
      // A partial scan still reports parsed additions and removals. Only the
      // cross-file move claim is withheld when coverage is incomplete.
      includeUnmatched: true,
    }),
  )
  const moves = input.crossFileCoverageComplete ? crossFileMoves(input.crossFileCandidates) : []
  const sections = mergeCrossFileMoves(local, moves, input.sectionsID, input.producerVersion)
  return sections.sort((left, right) => {
    const leftRange = left.headRange ?? left.baseRange
    const rightRange = right.headRange ?? right.baseRange
    return (
      (leftRange?.startLine ?? 0) - (rightRange?.startLine ?? 0) || left.id.localeCompare(right.id)
    )
  })
}
