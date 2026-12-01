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
    const char = source[cursor]
    if (char === "\\") cursor += 2
    else if (char === "[") {
      inCharacterClass = true
      cursor++
    } else if (char === "]") {
      inCharacterClass = false
      cursor++
    } else if (char === "/" && !inCharacterClass) {
      cursor++
      while (identifierPart(source[cursor])) cursor++
      return cursor
    } else if (char === "\n" || char === "\r") return start + 1
    else cursor++
  }
  return start + 1
}

function operatorAt(source: string, start: number): string {
  return OPERATORS.find((operator) => source.startsWith(operator, start)) ?? source[start]!
}

export function lexTypeScript(source: string): LexedSource {
  const tokens: LexToken[] = []
  const comments: LexToken[] = []
  let cursor = 0
  while (cursor < source.length) {
    const char = source[cursor]!
    if (/\s/.test(char)) {
      cursor++
      continue
    }

    const start = cursor
    const next = source[cursor + 1]
    if (char === "/" && next === "/") {
      cursor += 2
      while (cursor < source.length && source[cursor] !== "\n" && source[cursor] !== "\r") cursor++
      const token = {
        kind: "comment",
        value: source.slice(start, cursor),
        start,
        end: cursor,
      } as const
      tokens.push(token)
      comments.push(token)
      continue
    }
    if (char === "/" && next === "*") {
      const close = source.indexOf("*/", cursor + 2)
      cursor = close < 0 ? source.length : close + 2
      const token = {
        kind: "comment",
        value: source.slice(start, cursor),
        start,
        end: cursor,
      } as const
      tokens.push(token)
      comments.push(token)
      continue
    }
    if (char === "'" || char === '"') {
      cursor = quotedEnd(source, cursor, char)
      tokens.push({ kind: "string", value: source.slice(start, cursor), start, end: cursor })
      continue
    }
    if (char === "`") {
      cursor = templateEnd(source, cursor)
      tokens.push({ kind: "template", value: source.slice(start, cursor), start, end: cursor })
      continue
    }
    if (char === "/" && regexCanStart(tokens.at(-1))) {
      const end = regexEnd(source, cursor)
      if (end > cursor + 1) {
        cursor = end
        tokens.push({ kind: "string", value: source.slice(start, cursor), start, end: cursor })
        continue
      }
    }
    if (identifierStart(char)) {
      cursor++
      while (identifierPart(source[cursor])) cursor++
      tokens.push({ kind: "identifier", value: source.slice(start, cursor), start, end: cursor })
      continue
    }
    if (/[0-9]/.test(char)) {
      cursor++
      while (/[A-Za-z0-9_.]/.test(source[cursor] ?? "")) cursor++
      tokens.push({ kind: "number", value: source.slice(start, cursor), start, end: cursor })
      continue
    }

    const operator = operatorAt(source, cursor)
    cursor += operator.length
    tokens.push({ kind: "punctuation", value: operator, start, end: cursor })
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
