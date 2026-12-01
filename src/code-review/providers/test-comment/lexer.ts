import type { TestCommentRange } from "./contract.ts"

export type LexToken = {
  kind: "identifier" | "string" | "template" | "number" | "punctuation" | "comment"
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

const REGEX_PREFIX_WORDS = new Set([
  "await",
  "case",
  "delete",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
])

function identifierStart(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z_$]/.test(char)
}

function identifierPart(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_$]/.test(char)
}

function regexCanStart(previous: LexToken | undefined): boolean {
  if (!previous) return true
  if (previous.kind === "identifier") return REGEX_PREFIX_WORDS.has(previous.value)
  if (previous.kind === "string" || previous.kind === "template" || previous.kind === "number")
    return false
  return "([{,:;=!?&|+-*%^~<>".includes(previous.value)
}

function quotedEnd(source: string, start: number, quote: string): number {
  let cursor = start + 1
  while (cursor < source.length) {
    const char = source[cursor]
    if (char === "\\") cursor += 2
    else if (char === quote) return cursor + 1
    else cursor++
  }
  return source.length
}

function templateEnd(source: string, start: number): number {
  let cursor = start + 1
  while (cursor < source.length) {
    const char = source[cursor]
    if (char === "\\") cursor += 2
    else if (char === "`") return cursor + 1
    else cursor++
  }
  return source.length
}

function regexEnd(source: string, start: number): number {
  let cursor = start + 1
  let inCharacterClass = false
  while (cursor < source.length) {
    const escaped = escapedRegexEnd(source, cursor)
    if (escaped !== undefined) {
      cursor = escaped
      continue
    }
    const classState = regexCharacterClassState(source[cursor]!)
    if (classState !== undefined) {
      inCharacterClass = classState
      cursor++
      continue
    }
    const boundary = regexBoundary(source, cursor, inCharacterClass)
    if (boundary === "invalid") return start + 1
    if (boundary === "closed") return regexFlagsEnd(source, cursor + 1)
    cursor++
  }
  return start + 1
}

function escapedRegexEnd(source: string, cursor: number): number | undefined {
  return source[cursor] === "\\" ? cursor + 2 : undefined
}

function regexCharacterClassState(char: string): boolean | undefined {
  if (char === "[") return true
  if (char === "]") return false
  return undefined
}

function regexBoundary(
  source: string,
  cursor: number,
  inCharacterClass: boolean,
): "closed" | "invalid" | undefined {
  const char = source[cursor]
  if (char === "/" && !inCharacterClass) return "closed"
  if (char === "\n" || char === "\r") return "invalid"
  return undefined
}

function regexFlagsEnd(source: string, cursor: number): number {
  while (identifierPart(source[cursor])) cursor++
  return cursor
}

function operatorAt(source: string, start: number): string {
  return OPERATORS.find((operator) => source.startsWith(operator, start)) ?? source[start]!
}

function commentToken(source: string, start: number): LexToken | undefined {
  if (source.startsWith("//", start)) {
    let end = start + 2
    while (end < source.length && source[end] !== "\n" && source[end] !== "\r") end++
    return makeToken(source, "comment", start, end)
  }
  if (!source.startsWith("/*", start)) return undefined
  const close = source.indexOf("*/", start + 2)
  return makeToken(source, "comment", start, close < 0 ? source.length : close + 2)
}

function makeToken(
  source: string,
  kind: LexToken["kind"],
  start: number,
  end: number,
): LexToken {
  return { kind, value: source.slice(start, end), start, end }
}

function quotedToken(source: string, start: number): LexToken | undefined {
  const quote = source[start]!
  if (quote !== "'" && quote !== '"') return undefined
  return makeToken(source, "string", start, quotedEnd(source, start, quote))
}

function templateToken(source: string, start: number): LexToken | undefined {
  return source[start] === "`"
    ? makeToken(source, "template", start, templateEnd(source, start))
    : undefined
}

function regexToken(
  source: string,
  start: number,
  previous: LexToken | undefined,
): LexToken | undefined {
  if (source[start] !== "/" || !regexCanStart(previous)) return undefined
  const end = regexEnd(source, start)
  return end > start + 1 ? makeToken(source, "string", start, end) : undefined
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

function tokenAt(
  source: string,
  start: number,
  previous: LexToken | undefined,
): LexToken {
  return (
    commentToken(source, start) ??
    quotedToken(source, start) ??
    templateToken(source, start) ??
    regexToken(source, start, previous) ??
    identifierToken(source, start) ??
    numberToken(source, start) ??
    punctuationToken(source, start)
  )
}

export function lexTypeScript(source: string): LexedSource {
  const tokens: LexToken[] = []
  const comments: LexToken[] = []
  let cursor = 0
  while (cursor < source.length) {
    if (/\s/.test(source[cursor]!)) {
      cursor++
      continue
    }
    const token = tokenAt(source, cursor, tokens.at(-1))
    cursor = token.end
    tokens.push(token)
    if (token.kind === "comment") comments.push(token)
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
