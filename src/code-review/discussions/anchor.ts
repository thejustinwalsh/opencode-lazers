import { createHash } from "node:crypto"
import {
  CodeReviewAnchorSchema,
  CodeReviewRangeSchema,
  CodeReviewSymbolIdentitySchema,
  type CodeReviewAnchor,
  type CodeReviewRange,
  type CodeReviewSymbolIdentity,
} from "./contract.ts"
import { CodeReviewSourceIdentitySchema, type CodeReviewSourceIdentity } from "../contract.ts"
import type { CodeReviewResolver } from "../comparisons/resolver.ts"
import { isConfidentialSourcePath } from "../comparisons/git.ts"
import { redactReviewText } from "./privacy.ts"

type AnchorInput = {
  source: CodeReviewSourceIdentity
  range: CodeReviewRange
  symbol?: CodeReviewSymbolIdentity
}

type AnchorSourceWindow = Awaited<ReturnType<CodeReviewResolver["sourceWindow"]>>

/** Derive every excerpt byte from the immutable source selected by the server. */
export async function createAnchor(
  resolver: CodeReviewResolver,
  input: AnchorInput,
  anchorID: string,
  createdAt: number,
  signal: AbortSignal,
): Promise<CodeReviewAnchor> {
  const source = CodeReviewSourceIdentitySchema.parse(input.source)
  const range = CodeReviewRangeSchema.parse(input.range)
  if (isConfidentialSourcePath(source.path))
    throw new Error("Review discussions cannot anchor confidential source files")
  const window = await readRange(resolver, source, range, signal)
  const excerpt = redactReviewText(selectRange(window.text, range))
  const symbol = input.symbol
    ? await validateSymbol(resolver, source, range, input.symbol, signal)
    : undefined
  return CodeReviewAnchorSchema.parse({
    id: anchorID,
    source,
    range,
    excerpt,
    ...(symbol ? { symbol } : {}),
    createdAt,
  })
}

async function readRange(
  resolver: CodeReviewResolver,
  source: CodeReviewSourceIdentity,
  range: CodeReviewRange,
  signal: AbortSignal,
): Promise<AnchorSourceWindow> {
  if (range.endLine - range.startLine >= 500)
    throw new Error("Review anchors cover at most 500 source lines")
  return resolver.sourceWindow(
    {
      sessionID: "code-review-discussion",
      source,
      startLine: range.startLine,
      endLine: range.endLine,
    },
    signal,
  )
}

/** JavaScript slicing and string length are both UTF-16, matching the public coordinate contract. */
export function selectRange(text: string, range: CodeReviewRange): string {
  const offsets = offsetsForWindowRange(text, range)
  return text.slice(offsets.start, offsets.end)
}

export function selectSourceRange(text: string, range: CodeReviewRange): string {
  const offsets = offsetsForSourceRange(text, range)
  return text.slice(offsets.start, offsets.end)
}

export function sourceRangeOffsets(
  text: string,
  range: CodeReviewRange,
): { start: number; end: number } {
  return offsetsForSourceRange(text, range)
}

export type RangeEvidence = {
  text: string
  selectionStart: number
  selectionEnd: number
}

/** Exact surrounding lines make relocation conservative even for short selected tokens. */
export function rangeEvidence(
  text: string,
  range: CodeReviewRange,
  contextLines = 1,
): RangeEvidence {
  const offsets = offsetsForSourceRange(text, range)
  const lines = lineRecords(text)
  const firstIndex = range.startLine - 1
  const lastIndex = range.endLine - 1
  const first = lines[firstIndex]
  const last = lines[lastIndex]
  if (!first || !last) throw new Error("Pinned source range is unavailable")
  const contextStart = lines[Math.max(0, firstIndex - contextLines)]!.start
  const contextEnd = lines[Math.min(lines.length - 1, lastIndex + contextLines)]!.end
  return {
    text: text.slice(contextStart, contextEnd),
    selectionStart: offsets.start - contextStart,
    selectionEnd: offsets.end - contextStart,
  }
}

export function rangeAtOffset(
  text: string,
  startOffset: number,
  endOffset: number,
): CodeReviewRange {
  if (startOffset < 0 || endOffset <= startOffset || endOffset > text.length)
    throw new Error("Pinned source range is unavailable")
  const lines = lineRecords(text)
  const start = positionAt(lines, startOffset)
  const end = positionAt(lines, endOffset)
  return CodeReviewRangeSchema.parse({
    startLine: start.line,
    endLine: end.line,
    startCol: start.column,
    endCol: end.column,
  })
}

function offsetsForWindowRange(
  text: string,
  range: CodeReviewRange,
): { start: number; end: number } {
  const lines = lineRecords(text)
  if (lines.length !== range.endLine - range.startLine + 1)
    throw new Error("Pinned source range is unavailable")
  const start = lines[0]
  const end = lines.at(-1)
  return checkedOffsets(start, end, range)
}

function offsetsForSourceRange(
  text: string,
  range: CodeReviewRange,
): { start: number; end: number } {
  const lines = lineRecords(text)
  const start = lines[range.startLine - 1]
  const end = lines[range.endLine - 1]
  return checkedOffsets(start, end, range)
}

function checkedOffsets(
  start: ReturnType<typeof lineRecords>[number] | undefined,
  end: ReturnType<typeof lineRecords>[number] | undefined,
  range: CodeReviewRange,
): { start: number; end: number } {
  if (!start || !end) throw new Error("Pinned source range is unavailable")
  if (range.startCol > start.contentEnd - start.start || range.endCol > end.contentEnd - end.start)
    throw new Error("Review anchor columns extend past the selected source line")
  const startOffset = start.start + range.startCol
  const endOffset = end.start + range.endCol
  if (endOffset <= startOffset) throw new Error("Review anchor selects no source text")
  return { start: startOffset, end: endOffset }
}

function lineRecords(text: string): Array<{ start: number; contentEnd: number; end: number }> {
  const result: Array<{ start: number; contentEnd: number; end: number }> = []
  let start = 0
  while (start < text.length) {
    const newline = text.indexOf("\n", start)
    const end = newline < 0 ? text.length : newline + 1
    let contentEnd = newline < 0 ? text.length : newline
    if (contentEnd > start && text.charCodeAt(contentEnd - 1) === 13) contentEnd--
    result.push({ start, contentEnd, end })
    start = end
  }
  if (text.length === 0) result.push({ start: 0, contentEnd: 0, end: 0 })
  return result
}

function positionAt(
  lines: readonly { start: number; contentEnd: number; end: number }[],
  offset: number,
): { line: number; column: number } {
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    if (offset <= line.contentEnd || index === lines.length - 1)
      return { line: index + 1, column: Math.min(offset, line.contentEnd) - line.start }
    if (offset < line.end) return { line: index + 1, column: line.contentEnd - line.start }
  }
  const last = lines.at(-1)
  if (!last) throw new Error("Pinned source range is unavailable")
  return { line: lines.length, column: last.contentEnd - last.start }
}

async function validateSymbol(
  resolver: CodeReviewResolver,
  source: CodeReviewSourceIdentity,
  anchorRange: CodeReviewRange,
  raw: CodeReviewSymbolIdentity,
  signal: AbortSignal,
): Promise<CodeReviewSymbolIdentity> {
  const symbol = CodeReviewSymbolIdentitySchema.parse(raw)
  if (symbol.startLine > symbol.endLine) throw new Error("Review symbol range is invalid")
  if (!hasExactSymbolIdentity(symbol))
    throw new Error(
      "Review symbol identity requires a full range, qualified name, exact text hash and producer version",
    )
  assertAnchorWithinSymbol(anchorRange, symbol)
  const window = await readRange(resolver, source, symbol.range, signal)
  const exactText = selectRange(window.text, symbol.range)
  const actualHash = createHash("sha256").update(exactText).digest("hex")
  if (actualHash !== symbol.textHash) throw new Error("Review symbol hash does not match source")
  return redactSymbol(symbol)
}

type ExactSymbolIdentity = CodeReviewSymbolIdentity & {
  range: CodeReviewRange
  textHash: string
  qualifiedName: string
  producerVersion: string
}

function hasExactSymbolIdentity(symbol: CodeReviewSymbolIdentity): symbol is ExactSymbolIdentity {
  return Boolean(symbol.range && symbol.textHash && symbol.qualifiedName && symbol.producerVersion)
}

function assertAnchorWithinSymbol(anchorRange: CodeReviewRange, symbol: ExactSymbolIdentity): void {
  if (
    symbol.range.startLine !== symbol.startLine ||
    symbol.range.endLine !== symbol.endLine ||
    anchorRange.startLine < symbol.range.startLine ||
    anchorRange.endLine > symbol.range.endLine ||
    (anchorRange.startLine === symbol.range.startLine &&
      anchorRange.startCol < symbol.range.startCol) ||
    (anchorRange.endLine === symbol.range.endLine && anchorRange.endCol > symbol.range.endCol)
  )
    throw new Error("Review symbol range does not contain the selected anchor")
}

function redactSymbol(symbol: ExactSymbolIdentity): ExactSymbolIdentity {
  return {
    ...symbol,
    id: redactReviewText(symbol.id),
    name: redactReviewText(symbol.name),
    qualifiedName: redactReviewText(symbol.qualifiedName),
    kind: redactReviewText(symbol.kind),
    producerVersion: redactReviewText(symbol.producerVersion),
  }
}
