import { fingerprint } from "../../identity.ts"
import type { StructuralDiff } from "../structural/contract.ts"
import {
  CodeReviewSectionSchema,
  type CodeReviewRange,
  type CodeReviewSection,
  type CodeReviewSymbol,
} from "./contract.ts"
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

function childrenOf(facts: readonly InternalSymbolFact[]) {
  const children = new Map<string | null, InternalSymbolFact[]>()
  for (const fact of facts) {
    const parent = fact.symbol.parent
    const list = children.get(parent) ?? []
    list.push(fact)
    children.set(parent, list)
  }
  return (parent: InternalSymbolFact | undefined) => children.get(parent?.symbol.id ?? null) ?? []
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
  return (
    base !== undefined &&
    head !== undefined &&
    base.symbol.contentHash === head.symbol.contentHash &&
    base.symbol.textHash === head.symbol.textHash
  )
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
  output: CodeReviewSection[]
}

type ExactPairs = {
  exact: [InternalSymbolFact, InternalSymbolFact][]
  remainingBases: InternalSymbolFact[]
  remainingHeads: InternalSymbolFact[]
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

function matchOccurrences(
  bases: readonly InternalSymbolFact[],
  heads: readonly InternalSymbolFact[],
  pairedParent: boolean,
): ExactPairs {
  const identity = { exact: [], remainingBases: [...bases], remainingHeads: [...heads] }
  const byContent = pairByKey(identity, pairedParent, (fact) => fact.ownHash)
  const bySignature = pairByKey(byContent, pairedParent, (fact) => fact.signatureHash)
  const byOccurrence = pairByOccurrence(bySignature, pairedParent)
  const order = new Map(heads.map((head, index) => [head, index]))
  byOccurrence.exact.sort(([, left], [, right]) => order.get(left)! - order.get(right)!)
  return byOccurrence
}

function sameDeclaration(
  base: InternalSymbolFact,
  head: InternalSymbolFact,
  pairedParent: boolean,
): boolean {
  if (base.symbol.kind !== head.symbol.kind) return false
  return pairedParent
    ? base.symbol.name === head.symbol.name
    : base.symbol.qualifiedName === head.symbol.qualifiedName
}

function pairByKey(
  matched: ExactPairs,
  pairedParent: boolean,
  keyOf: (fact: InternalSymbolFact) => string | null,
): ExactPairs {
  const result: ExactPairs = {
    exact: [...matched.exact],
    remainingBases: [...matched.remainingBases],
    remainingHeads: [...matched.remainingHeads],
  }
  for (const head of [...result.remainingHeads]) {
    const key = keyOf(head)
    if (key === null) continue
    const index = result.remainingBases.findIndex(
      (base) => sameDeclaration(base, head, pairedParent) && keyOf(base) === key,
    )
    if (index === -1) continue
    result.exact.push([result.remainingBases.splice(index, 1)[0]!, head])
    result.remainingHeads.splice(result.remainingHeads.indexOf(head), 1)
  }
  return result
}

function pairByOccurrence(matched: ExactPairs, pairedParent: boolean): ExactPairs {
  const result: ExactPairs = {
    exact: [...matched.exact],
    remainingBases: [...matched.remainingBases],
    remainingHeads: [...matched.remainingHeads],
  }
  for (const head of [...result.remainingHeads]) {
    const index = result.remainingBases.findIndex(
      (base) => sameDeclaration(base, head, pairedParent) && base.occurrence === head.occurrence,
    )
    if (index === -1) continue
    result.exact.push([result.remainingBases.splice(index, 1)[0]!, head])
    result.remainingHeads.splice(result.remainingHeads.indexOf(head), 1)
  }
  return result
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

function renamedPair(
  base: InternalSymbolFact,
  head: InternalSymbolFact,
  remainingBases: readonly InternalSymbolFact[],
  remainingHeads: readonly InternalSymbolFact[],
): boolean {
  const sameShape = (candidate: InternalSymbolFact) =>
    candidate.symbol.kind === head.symbol.kind &&
    candidate.shapeHash === head.shapeHash &&
    candidate.symbol.name !== head.symbol.name
  const candidates = remainingBases.filter(sameShape)
  if (candidates.length !== 1 || candidates[0] !== base) return false
  return (
    remainingHeads.filter(
      (candidate) =>
        candidate.symbol.kind === base.symbol.kind &&
        candidate.shapeHash === base.shapeHash &&
        candidate.symbol.name !== base.symbol.name,
    ).length === 1
  )
}

function processRenames(context: PairContext, matched: ExactPairs) {
  for (const head of [...matched.remainingHeads]) {
    const base = matched.remainingBases.find((candidate) =>
      renamedPair(candidate, head, matched.remainingBases, matched.remainingHeads),
    )
    if (!base) continue
    matched.remainingBases.splice(matched.remainingBases.indexOf(base), 1)
    matched.remainingHeads.splice(matched.remainingHeads.indexOf(head), 1)
    pairOne(context, base, head, "renamed")
    visitPairs(context, context.baseChildren(base), context.headChildren(head), base, head)
  }
}

function processUnmatched(context: PairContext, matched: ExactPairs) {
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
}): CodeReviewSection[] {
  if (input.diff.engine !== "difftastic") return []
  const baseMarks = marksOf(input.diff, "base", input.base.text)
  const headMarks = marksOf(input.diff, "head", input.head.text)
  const baseOwned = ownerByMark(baseMarks, input.base.facts)
  const headOwned = ownerByMark(headMarks, input.head.facts)
  const symbols = pairFacts({
    sectionsID: input.sectionsID,
    producerVersion: input.producerVersion,
    base: input.base,
    head: input.head,
    baseMarks: baseOwned.owned,
    headMarks: headOwned.owned,
  })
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
