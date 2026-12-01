import type { LexToken } from "./lexer.ts"
import type { SourceSpan } from "./assertions.ts"

export type CommentObservation = {
  rule: "doc-restates-signature" | "commented-out-code"
  commentKind: "documentation" | "ordinary"
  span: SourceSpan
  targetName?: string
  related?: SourceSpan
  statementCount?: number
}

export type CommentAnalysis = {
  observations: CommentObservation[]
  exceededLimit: boolean
}

type DeclarationTarget = {
  name: string
  signatureWords: Set<string>
  span: SourceSpan
}

const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "of",
  "in",
  "is",
  "are",
  "to",
  "for",
  "this",
  "that",
  "these",
  "those",
  "and",
  "or",
  "with",
  "by",
  "on",
  "as",
  "its",
  "it",
  "from",
  "be",
  "at",
  "s",
  "param",
  "parameter",
  "argument",
  "arguments",
  "return",
  "returns",
  "returned",
  "result",
  "value",
])

const DECLARATION_KEYWORDS = new Set([
  "function",
  "class",
  "interface",
  "type",
  "enum",
  "const",
  "let",
  "var",
])
const INITIALIZED_DECLARATIONS = new Set(["const", "let", "var", "type"])
const MODIFIERS = new Set([
  "export",
  "default",
  "declare",
  "async",
  "abstract",
  "public",
  "protected",
  "private",
  "static",
  "readonly",
  "override",
])

function words(text: string): string[] {
  const splitCamel = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
  return splitCamel
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((word) => {
      const lower = word.toLowerCase()
      if (lower.length > 3 && lower.endsWith("ies")) return `${lower.slice(0, -3)}y`
      if (lower.length > 4 && /(?:sses|ches|shes|xes|zes)$/.test(lower)) return lower.slice(0, -2)
      if (lower.length > 2 && lower.endsWith("s") && !lower.endsWith("ss"))
        return lower.slice(0, -1)
      return lower
    })
}

function documentationText(token: LexToken): string {
  if (token.value.startsWith("//")) return token.value.replace(/^\/\/\/?/, "")
  return token.value
    .replace(/^\/\*\*/, "")
    .replace(/\*\/$/, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\*(?!\/)\s?/, "").trim())
    .filter((line) => !line.startsWith("```") && !line.startsWith("@example"))
    .join(" ")
    .replace(/@\w+/g, " ")
}

function bodyText(token: LexToken): string {
  if (token.value.startsWith("//")) return token.value.slice(2).trim()
  return token.value
    .replace(/^\/\*/, "")
    .replace(/\*\/$/, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\*(?!\/)\s?/, "").trim())
    .join("\n")
    .trim()
}

function docComment(token: LexToken): boolean {
  return token.value.startsWith("/**") && !token.value.startsWith("/***")
}

function nextDeclaration(
  source: string,
  comments: readonly LexToken[],
  code: readonly LexToken[],
  token: LexToken,
): DeclarationTarget | undefined {
  const startIndex = declarationStartIndex(source, code, token)
  if (startIndex === undefined) return undefined
  const nameIndex = declarationNameIndex(code, startIndex)
  if (nameIndex === undefined) return undefined
  const nameToken = code[nameIndex]
  if (!nameToken || nameToken.kind !== "identifier" || nameToken.value.length > 200)
    return undefined
  const signatureEndIndex = declarationSignatureEnd(code, nameIndex)
  const endToken = code[Math.max(nameIndex, signatureEndIndex)]!
  if (hasInterveningComment(source, comments, token, nameToken)) return undefined
  return {
    name: nameToken.value,
    signatureWords: declarationWords(code, nameIndex, signatureEndIndex),
    span: { start: code[startIndex]!.start, end: endToken.end },
  }
}

function declarationStartIndex(
  source: string,
  code: readonly LexToken[],
  token: LexToken,
): number | undefined {
  const startIndex = code.findIndex((candidate) => candidate.start >= token.end)
  if (startIndex < 0 || source.slice(token.end, code[startIndex]!.start).trim() !== "")
    return undefined
  return startIndex
}

function declarationNameIndex(code: readonly LexToken[], startIndex: number): number | undefined {
  let keywordIndex = startIndex
  while (keywordIndex < code.length && MODIFIERS.has(code[keywordIndex]!.value)) keywordIndex++
  if (keywordIndex >= code.length || !DECLARATION_KEYWORDS.has(code[keywordIndex]!.value))
    return undefined
  return keywordIndex + 1
}

function declarationSignatureEnd(code: readonly LexToken[], nameIndex: number): number {
  let endIndex = Math.min(code.length - 1, nameIndex + 100)
  const initialized = INITIALIZED_DECLARATIONS.has(code[nameIndex - 1]!.value)
  for (let index = nameIndex + 1; index < code.length && index <= nameIndex + 100; index++) {
    const boundary =
      initialized && code[index]!.value === "="
        ? index - 1
        : signatureBoundary(code, index, nameIndex)
    if (boundary === undefined) continue
    endIndex = boundary
    break
  }
  return endIndex
}

function signatureBoundary(
  code: readonly LexToken[],
  index: number,
  nameIndex: number,
): number | undefined {
  const value = code[index]!.value
  if (value === "=>") return index
  if (value === ";") return index - 1
  if (value === "{") {
    const previous = code[index - 1]
    if (previous?.value === ")" || previous?.value === "=>" || index > nameIndex) return index - 1
  }
  return undefined
}

function declarationWords(
  code: readonly LexToken[],
  nameIndex: number,
  signatureEndIndex: number,
): Set<string> {
  const identifiers = code
    .slice(nameIndex, Math.max(nameIndex + 1, signatureEndIndex + 1))
    .filter((candidate) => candidate.kind === "identifier")
  return new Set(identifiers.flatMap((candidate) => words(candidate.value)))
}

function hasInterveningComment(
  source: string,
  comments: readonly LexToken[],
  token: LexToken,
  nameToken: LexToken,
): boolean {
  return comments.some(
    (comment) =>
      comment !== token &&
      comment.start >= token.end &&
      comment.end <= nameToken.start &&
      source.slice(token.end, comment.start).trim() === "",
  )
}

function restates(target: DeclarationTarget, text: string): boolean {
  const found = words(text)
  const meaningful = found.filter((word) => !STOP_WORDS.has(word))
  return meaningful.length > 0 && meaningful.every((word) => target.signatureWords.has(word))
}

function codeLikeComment(text: string): number {
  const normalized = text.trim()
  if (!normalized || normalized.length > 600 || normalized.includes("```")) return 0
  const lines = normalized
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0 || lines.length > 12) return 0
  const statementStarts = [
    /^(?:const|let|var)\s+[$\w{[][^;]*=\s*\S/,
    /^(?:throw|return)\s+.*(?:[;=+*/().'"`]|=>)\s*;?$/,
    /^if\s*\([^)]*\)\s*(?:\{|return\b|throw\b|[$\w.]+\s*\()/,
    /^(?:for|while|switch)\s*\([^)]*\)\s*(?:\{|[$\w.]+\s*\()/,
    /^(?:try|else)\s*\{/,
    /^function\s+[$\w]+\s*\(/,
    /^class\s+[$\w]+(?:\s+extends\s+[$\w.]+)?\s*\{/,
    /^import\s+(?:(?:[\w$*{][^;]*\sfrom\s+)?(?:"[^"]+"|'[^']+'))\s*;?$/,
    /^export\s+(?:default\s+)?(?:function|class|const|let|var|type|interface)\b/,
  ]
  const structuralLine = /^(?:[})\]]+;?)$/
  const assignment = /^[\w$.[\]()]+\s*(?:=|\+=|-=|\+\+|--)\s*.+[;]$/
  const callStatement = /^[\w$]+(?:\.[\w$]+)*\s*\([^;\n]*\)\s*;$/
  const isStatement = (line: string) =>
    statementStarts.some((pattern) => pattern.test(line)) ||
    assignment.test(line) ||
    callStatement.test(line)
  if (lines.some((line) => !isStatement(line) && !structuralLine.test(line))) return 0
  return lines.filter(isStatement).length
}

const MAX_COMMENT_TOKENS = 1_000

function changedHeadComments(
  base: readonly LexToken[],
  head: readonly LexToken[],
): { changed: LexToken[]; exceededLimit: boolean } {
  if (base.length > MAX_COMMENT_TOKENS || head.length > MAX_COMMENT_TOKENS)
    return { changed: [], exceededLimit: true }
  const width = head.length + 1
  const lcs = commentLcsTable(base, head, width)
  const matchedHead = matchedHeadIndices(base, head, lcs, width)
  return {
    changed: head.filter((_, index) => !matchedHead.has(index)),
    exceededLimit: false,
  }
}

function commentLcsTable(
  base: readonly LexToken[],
  head: readonly LexToken[],
  width: number,
): Uint16Array {
  const lcs = new Uint16Array((base.length + 1) * width)
  for (let baseIndex = base.length - 1; baseIndex >= 0; baseIndex--) {
    const row = baseIndex * width
    const nextRow = (baseIndex + 1) * width
    for (let headIndex = head.length - 1; headIndex >= 0; headIndex--) {
      lcs[row + headIndex] =
        base[baseIndex]!.value === head[headIndex]!.value
          ? lcs[nextRow + headIndex + 1]! + 1
          : Math.max(lcs[nextRow + headIndex]!, lcs[row + headIndex + 1]!)
    }
  }
  return lcs
}

function matchedHeadIndices(
  base: readonly LexToken[],
  head: readonly LexToken[],
  lcs: Uint16Array,
  width: number,
): Set<number> {
  const matchedHead = new Set<number>()
  let baseIndex = 0
  let headIndex = 0
  while (baseIndex < base.length && headIndex < head.length) {
    if (base[baseIndex]!.value === head[headIndex]!.value) {
      matchedHead.add(headIndex)
      baseIndex++
      headIndex++
    } else if (
      lcs[(baseIndex + 1) * width + headIndex]! >= lcs[baseIndex * width + headIndex + 1]!
    ) {
      baseIndex++
    } else {
      headIndex++
    }
  }
  return matchedHead
}

export function observeChangedComments(
  baseComments: readonly LexToken[],
  headComments: readonly LexToken[],
  headTokens: readonly LexToken[],
  headSource: string,
): CommentAnalysis {
  const result = changedHeadComments(baseComments, headComments)
  if (result.exceededLimit) return { observations: [], exceededLimit: true }
  const code = headTokens.filter((token) => token.kind !== "comment")
  const observations: CommentObservation[] = []
  for (const comment of result.changed) {
    const doc = docComment(comment)
    const target = nextDeclaration(headSource, headComments, code, comment)
    if (doc && target && restates(target, documentationText(comment))) {
      observations.push({
        rule: "doc-restates-signature",
        commentKind: "documentation",
        span: { start: comment.start, end: comment.end },
        targetName: target.name,
        related: target.span,
      })
      continue
    }
    if (doc) continue
    const statementCount = codeLikeComment(bodyText(comment))
    if (statementCount > 0) {
      observations.push({
        rule: "commented-out-code",
        commentKind: "ordinary",
        span: { start: comment.start, end: comment.end },
        ...(target ? { targetName: target.name, related: target.span } : {}),
        statementCount,
      })
    }
  }
  return { observations, exceededLimit: false }
}
