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

const PUNCTUATION_TYPES = new Set([";", ","])
const QUOTE_TYPES = new Set(["'", '"'])

function pythonStringStartShape(node: Node): string {
  const prefix = /^([rubf]*)(?:"{1,3}|'{1,3})$/i.exec(node.text)?.[1]
  return prefix === undefined
    ? `${node.type}:${JSON.stringify(node.text)}`
    : `${node.type}:${prefix.toLowerCase()}quote`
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

function specialNodeShape(
  node: Node,
  excluded: ReadonlySet<number>,
  replaceName: Node | undefined,
): string | undefined {
  if (ignoredNode(node, excluded)) return ""
  if (replaceName?.id === node.id) return "name:placeholder"
  return undefined
}

function subtreeShape(
  node: Node,
  excluded: ReadonlySet<number> = new Set<number>(),
  replaceName?: Node,
  foldQuotes = false,
): string {
  const special = specialNodeShape(node, excluded, replaceName)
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
