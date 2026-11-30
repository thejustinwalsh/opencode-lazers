import type { InternalSymbolFact } from "../../code-review/symbols/worker-protocol.ts"
import type { SourceSearchRange } from "./contract.ts"

export type SearchMatch = {
  score: number
  matchKind: "path" | "name" | "literal" | "lexical"
  line: number
}

const words = (value: string) => [
  ...new Set([...value.matchAll(/[\p{L}\p{N}_$]+/gu)].map((match) => match[0]!.toLowerCase())),
]

export function queryTerms(query: string): string[] {
  const terms = words(query)
  if (terms.length > 12) throw new Error("Source search accepts at most 12 query terms")
  return terms
}

function linesWithTerms(source: string, terms: readonly string[]): Map<string, number[]> {
  const selected = new Set(terms)
  const result = new Map(terms.map((term) => [term, [] as number[]]))
  const lines = source.split("\n")
  lines.forEach((line, index) => {
    for (const term of words(line)) {
      if (selected.has(term)) result.get(term)!.push(index + 1)
    }
  })
  return result
}

function linesWithLiteral(source: string, query: string): number[] {
  const starts = [0]
  for (let at = 0; at < source.length; at++) if (source.charCodeAt(at) === 10) starts.push(at + 1)
  const lines: number[] = []
  let offset = 0
  while (lines.length < 500) {
    const found = source.indexOf(query, offset)
    if (found < 0) break
    let low = 0
    let high = starts.length
    while (low + 1 < high) {
      const middle = (low + high) >>> 1
      if (starts[middle]! <= found) low = middle
      else high = middle
    }
    const line = low + 1
    if (lines.at(-1) !== line) lines.push(line)
    offset = found + Math.max(1, query.length)
  }
  return lines
}

function firstLineInRange(
  lines: readonly number[],
  start: number,
  end: number,
): number | undefined {
  let low = 0
  let high = lines.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (lines[middle]! < start) low = middle + 1
    else high = middle
  }
  const line = lines[low]
  return line !== undefined && line <= end ? line : undefined
}

function containsLine(lines: readonly number[], range: SourceSearchRange): number | undefined {
  return firstLineInRange(lines, range.startLine, range.endLine)
}

function matchingTerms(
  positions: ReadonlyMap<string, readonly number[]>,
  range: SourceSearchRange,
): { terms: Set<string>; line?: number } {
  const matched = new Set<string>()
  let first: number | undefined
  for (const [term, lines] of positions) {
    const line = firstLineInRange(lines, range.startLine, range.endLine)
    if (line === undefined) continue
    matched.add(term)
    if (first === undefined || line < first) first = line
  }
  return { terms: matched, ...(first === undefined ? {} : { line: first }) }
}

export function sourceLineMatches(
  source: string,
  query: string,
  terms: readonly string[],
): { literalLines: number[]; termLines: Map<string, number[]> } {
  return {
    literalLines: linesWithLiteral(source, query),
    termLines: linesWithTerms(source, terms),
  }
}

export function rankSymbol(input: {
  query: string
  terms: readonly string[]
  path: string
  fact: InternalSymbolFact
  literalLines: readonly number[]
  termLines: ReadonlyMap<string, readonly number[]>
}): SearchMatch | undefined {
  const { query, terms, path, fact, literalLines, termLines } = input
  const symbol = fact.symbol
  const name = symbol.name
  const qualifiedName = symbol.qualifiedName
  if (query === qualifiedName)
    return { score: 1_500, matchKind: "name", line: symbol.range.startLine }
  if (query === name) return { score: 1_450, matchKind: "name", line: symbol.range.startLine }
  if (query.toLowerCase() === qualifiedName.toLowerCase())
    return { score: 1_400, matchKind: "name", line: symbol.range.startLine }
  if (query.toLowerCase() === name.toLowerCase())
    return { score: 1_350, matchKind: "name", line: symbol.range.startLine }

  const literalLine = containsLine(literalLines, symbol.range)
  if (literalLine !== undefined) return { score: 1_250, matchKind: "literal", line: literalLine }

  const symbolTerms = new Set([...words(name), ...words(qualifiedName)])
  const nameMatches = terms.filter((term) => symbolTerms.has(term)).length
  const bodyMatches = matchingTerms(termLines, symbol.range)
  const pathTerms = words(path)
  const pathMatches = terms.filter((term) => pathTerms.includes(term)).length
  const signatureTerms = new Set(words(symbol.signature ?? ""))
  const signatureMatches = terms.filter((term) => signatureTerms.has(term)).length
  const foundTerms = new Set([
    ...terms.filter((term) => symbolTerms.has(term)),
    ...terms.filter((term) => signatureTerms.has(term)),
    ...bodyMatches.terms,
    ...terms.filter((term) => pathTerms.includes(term)),
  ])
  if (terms.length === 0 || foundTerms.size !== terms.length) return undefined
  const score =
    400 +
    nameMatches * 100 +
    signatureMatches * 55 +
    bodyMatches.terms.size * 35 +
    pathMatches * 10 +
    Math.round(
      ((nameMatches + signatureMatches + bodyMatches.terms.size) * 20) / Math.max(1, terms.length),
    )
  return {
    score: Math.min(1_099, score),
    matchKind: "lexical",
    line: bodyMatches.line ?? symbol.range.startLine,
  }
}

export function rankFile(input: {
  query: string
  terms: readonly string[]
  path: string
  literalLines: readonly number[]
  termLines: ReadonlyMap<string, readonly number[]>
}): SearchMatch | undefined {
  const { query, terms, path, literalLines, termLines } = input
  if (query === path) return { score: 1_600, matchKind: "path", line: 1 }
  const literalLine = literalLines[0]
  if (literalLine !== undefined) return { score: 1_100, matchKind: "literal", line: literalLine }
  const fileTerms = words(path)
  const termLine = matchingTerms(termLines, {
    startLine: 1,
    startCol: 0,
    endLine: Number.MAX_SAFE_INTEGER,
    endCol: 0,
  })
  const matched = terms.filter((term) => fileTerms.includes(term)).length
  const foundTerms = new Set([
    ...terms.filter((term) => fileTerms.includes(term)),
    ...termLine.terms,
  ])
  if (terms.length === 0 || foundTerms.size !== terms.length) return undefined
  return {
    score: 250 + matched * 20 + (termLine.line === undefined ? 0 : 20),
    matchKind: "lexical",
    line: termLine.line ?? 1,
  }
}

export function compareSearchResults(
  left: {
    score: number
    path: string
    qualifiedName: string
    range: SourceSearchRange
    id: string
  },
  right: {
    score: number
    path: string
    qualifiedName: string
    range: SourceSearchRange
    id: string
  },
): number {
  return (
    right.score - left.score ||
    left.path.localeCompare(right.path) ||
    left.qualifiedName.localeCompare(right.qualifiedName) ||
    left.range.startLine - right.range.startLine ||
    left.range.startCol - right.range.startCol ||
    left.id.localeCompare(right.id)
  )
}
