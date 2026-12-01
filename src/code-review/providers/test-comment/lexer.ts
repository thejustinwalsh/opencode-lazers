import type { TestCommentRange } from "./contract.ts"
import type { LexicalSpan } from "../../symbols/worker-protocol.ts"

export type LexToken = {
  kind: "identifier" | "number" | "punctuation" | LexicalSpan["kind"]
  value: string
  start: number
  end: number
}

export type LexedSource = {
  tokens: LexToken[]
  comments: LexToken[]
}

const OPERATORS = [
  "===",
  "!==",
  ">>>",
  "**=",
  "&&=",
  "||=",
  "??=",
  "=>",
  "==",
  "!=",
  "<=",
  ">=",
  "&&",
  "||",
  "??",
  "?.",
  "++",
  "--",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "**",
  "<<",
  ">>",
] as const

function identifierStart(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z_$]/.test(char)
}

function identifierPart(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_$]/.test(char)
}

function operatorAt(source: string, start: number): string {
  return OPERATORS.find((operator) => source.startsWith(operator, start)) ?? source[start]!
}

function makeToken(source: string, kind: LexToken["kind"], start: number, end: number): LexToken {
  return { kind, value: source.slice(start, end), start, end }
}

function identifierToken(source: string, start: number): LexToken | undefined {
  if (!identifierStart(source[start])) return undefined
  let end = start + 1
  while (identifierPart(source[end])) end++
  return makeToken(source, "identifier", start, end)
}

function numberToken(source: string, start: number): LexToken | undefined {
  if (!/[0-9]/.test(source[start]!)) return undefined
  let end = start + 1
  while (/[A-Za-z0-9_.]/.test(source[end] ?? "")) end++
  return makeToken(source, "number", start, end)
}

function punctuationToken(source: string, start: number): LexToken {
  const operator = operatorAt(source, start)
  return makeToken(source, "punctuation", start, start + operator.length)
}

function tokenAt(source: string, start: number): LexToken {
  return (
    identifierToken(source, start) ?? numberToken(source, start) ?? punctuationToken(source, start)
  )
}

export function lexTypeScript(source: string, spans: readonly LexicalSpan[]): LexedSource {
  const tokens: LexToken[] = []
  const comments = spans
    .filter((span) => span.kind === "comment")
    .map(({ kind, start, end }) => makeToken(source, kind, start, end))
  let cursor = 0
  let spanIndex = 0
  while (cursor < source.length) {
    while (spans[spanIndex] && spans[spanIndex]!.start < cursor) spanIndex++
    const span = spans[spanIndex]
    if (span?.start === cursor) {
      tokens.push(makeToken(source, span.kind, span.start, span.end))
      cursor = span.end
      spanIndex++
      continue
    }
    if (/\s/.test(source[cursor]!)) {
      cursor++
      continue
    }
    const token = tokenAt(source, cursor)
    cursor = token.end
    tokens.push(token)
  }
  return { tokens, comments }
}

export function delimiterPairs(tokens: readonly LexToken[]): Map<number, number> {
  const opening = new Map<string, string>([
    ["(", ")"],
    ["[", "]"],
    ["{", "}"],
  ])
  const stack: Array<{ index: number; close: string }> = []
  const pairs = new Map<number, number>()
  for (let index = 0; index < tokens.length; index++) {
    const value = tokens[index]!.value
    const close = opening.get(value)
    if (close) stack.push({ index, close })
    else if ([...opening.values()].includes(value)) {
      const top = stack.at(-1)
      if (top?.close === value) {
        stack.pop()
        pairs.set(top.index, index)
        pairs.set(index, top.index)
      }
    }
  }
  return pairs
}

function lineStarts(source: string): number[] {
  const starts = [0]
  for (let index = 0; index < source.length; index++) {
    if (source[index] === "\r") {
      if (source[index + 1] === "\n") index++
      starts.push(index + 1)
    } else if (source[index] === "\n") starts.push(index + 1)
  }
  return starts
}

function positionAt(starts: readonly number[], offset: number): { line: number; column: number } {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (starts[middle]! <= offset) low = middle
    else high = middle - 1
  }
  return { line: low + 1, column: offset - starts[low]! }
}

export function sourceRange(source: string, start: number, end: number): TestCommentRange {
  const starts = lineStarts(source)
  const from = positionAt(starts, start)
  const to = positionAt(starts, end)
  return {
    startLine: from.line,
    startCol: from.column,
    endLine: to.line,
    endCol: to.column,
  }
}

export function fullSourceRange(source: string): TestCommentRange {
  return sourceRange(source, 0, source.length)
}
