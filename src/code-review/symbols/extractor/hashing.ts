import { createHash } from "node:crypto"
import type { Node } from "web-tree-sitter"
import type { CodeReviewRange } from "../contract.ts"
import type { Declaration } from "./shared.ts"
import { isComment } from "./shared.ts"

export const sha = (value: string): string => createHash("sha256").update(value).digest("hex")

export function rangeOf(start: Node, end: Node): CodeReviewRange {
  return {
    startLine: start.startPosition.row + 1,
    startCol: start.startPosition.column,
    endLine: end.endPosition.row + 1,
    endCol: end.endPosition.column,
  }
}

function ignoredNode(node: Node, excluded: ReadonlySet<number>): boolean {
  return excluded.has(node.id) || isComment(node)
}

const PUNCTUATION_TYPES = new Set([";"])
const QUOTE_TYPES = new Set(["'", '"'])
const OPTIONAL_TRAILING_COMMA_PARENTS = new Set([
  "argument_list",
  "arguments",
  "array",
  "array_pattern",
  "dictionary",
  "export_clause",
  "formal_parameters",
  "list",
  "named_imports",
  "object",
  "object_pattern",
  "object_type",
  "parameters",
  "type_arguments",
  "type_parameters",
])
const CLOSING_DELIMITERS = new Set([")", "]", "}", ">"])
const ARRAY_COMMA_PARENTS = new Set(["array", "array_pattern"])

function pythonStringStartShape(node: Node): string {
  const prefix = /^([rubf]*)(?:"{1,3}|'{1,3})$/i.exec(node.text)?.[1]
  return prefix === undefined
    ? `${node.type}:${JSON.stringify(node.text)}`
    : `${node.type}:${prefix.toLowerCase()}quote`
}

function nextSyntaxSibling(node: Node): Node | null {
  let sibling = node.nextSibling
  while (sibling && isComment(sibling)) sibling = sibling.nextSibling
  return sibling
}

function previousSyntaxSibling(node: Node): Node | null {
  let sibling = node.previousSibling
  while (sibling && isComment(sibling)) sibling = sibling.previousSibling
  return sibling
}

function optionalCommaList(parent: Node, foldQuotes: boolean): boolean {
  return (
    OPTIONAL_TRAILING_COMMA_PARENTS.has(parent.type) || (parent.type === "tuple_type" && foldQuotes)
  )
}

function closesDelimitedList(node: Node): boolean {
  const closing = nextSyntaxSibling(node)
  return closing !== null && CLOSING_DELIMITERS.has(closing.type)
}

function arrayElision(node: Node, parent: Node): boolean {
  if (!ARRAY_COMMA_PARENTS.has(parent.type)) return false
  const previous = previousSyntaxSibling(node)
  return previous === null || previous.type === "," || previous.type === "["
}

function safeTrailingComma(node: Node, parent: Node, foldQuotes: boolean): boolean {
  return (
    optionalCommaList(parent, foldQuotes) &&
    closesDelimitedList(node) &&
    !arrayElision(node, parent)
  )
}

function optionalTrailingComma(node: Node, foldQuotes: boolean): boolean {
  const parent = node.parent
  return node.type === "," && parent !== null && safeTrailingComma(node, parent, foldQuotes)
}

function leafShape(node: Node, foldQuotes: boolean): string {
  if (PUNCTUATION_TYPES.has(node.type)) return ""
  if (foldQuotes && QUOTE_TYPES.has(node.type)) return "quote"
  if (foldQuotes && node.type === "string_start") return pythonStringStartShape(node)
  if (foldQuotes && node.type === "string_end") return `${node.type}:quote`
  return `${node.type}:${JSON.stringify(node.text)}`
}

function childShape(
  node: Node,
  excluded: ReadonlySet<number>,
  replaceName: Node | undefined,
  foldQuotes: boolean,
): string {
  const children = node.children
    .filter((child): child is Node => child !== null)
    .map((child) => subtreeShape(child, excluded, replaceName, foldQuotes))
    .filter(Boolean)
  return `(${node.type} ${children.join(" ")})`
}

function ignoredShapeNode(node: Node, excluded: ReadonlySet<number>, foldQuotes: boolean): boolean {
  return ignoredNode(node, excluded) || optionalTrailingComma(node, foldQuotes)
}

function specialNodeShape(
  node: Node,
  excluded: ReadonlySet<number>,
  replaceName: Node | undefined,
  foldQuotes: boolean,
): string | undefined {
  if (ignoredShapeNode(node, excluded, foldQuotes)) return ""
  if (replaceName?.id === node.id) return "name:placeholder"
  return undefined
}

function subtreeShape(
  node: Node,
  excluded: ReadonlySet<number> = new Set<number>(),
  replaceName?: Node,
  foldQuotes = false,
): string {
  const special = specialNodeShape(node, excluded, replaceName, foldQuotes)
  if (special !== undefined) return special
  return node.childCount === 0
    ? leafShape(node, foldQuotes)
    : childShape(node, excluded, replaceName, foldQuotes)
}

function boundaryShape(node: Node, endIndex: number, foldQuotes: boolean): string | undefined {
  if (node.startIndex >= endIndex) return ""
  if (isComment(node)) return ""
  if (node.endIndex <= endIndex) return subtreeShape(node, new Set(), undefined, foldQuotes)
  return undefined
}

function partialLeafShape(node: Node, endIndex: number): string | undefined {
  if (node.childCount !== 0) return undefined
  return `${node.type}:${JSON.stringify(node.text.slice(0, endIndex - node.startIndex))}`
}

function partialChildShape(node: Node, endIndex: number, foldQuotes: boolean): string {
  const children = node.children
    .filter((child): child is Node => child !== null)
    .map((child) => subtreeShapeUntil(child, endIndex, foldQuotes))
    .filter(Boolean)
  return `(${node.type} ${children.join(" ")})`
}

function subtreeShapeUntil(node: Node, endIndex: number, foldQuotes: boolean): string {
  const boundary = boundaryShape(node, endIndex, foldQuotes)
  if (boundary !== undefined) return boundary
  const leaf = partialLeafShape(node, endIndex)
  return leaf ?? partialChildShape(node, endIndex, foldQuotes)
}

export function ownText(source: string, declaration: Declaration): string {
  const holes = declaration.children
    .map((child) => [child.rangeStart.startIndex, child.node.endIndex] as const)
    .sort(([left], [right]) => left - right)
  let cursor = declaration.rangeStart.startIndex
  let value = ""
  for (const [start, end] of holes) {
    if (start < cursor || end > declaration.node.endIndex) continue
    value += source.slice(cursor, start)
    cursor = end
  }
  return value + source.slice(cursor, declaration.node.endIndex)
}

export function signatureHash(declaration: Declaration, foldQuotes = false): string | null {
  if (!declaration.signatureEnd) return null
  return sha(subtreeShapeUntil(declaration.node, declaration.signatureEnd.endIndex, foldQuotes))
}

export function normalizedContent(
  declaration: Declaration,
  excluded = new Set<number>(),
  replaceName?: Node,
  foldQuotes = false,
): string {
  return (declaration.contentNodes ?? [declaration.node])
    .map((node) => subtreeShape(node, excluded, replaceName, foldQuotes))
    .filter(Boolean)
    .join(" ")
}
