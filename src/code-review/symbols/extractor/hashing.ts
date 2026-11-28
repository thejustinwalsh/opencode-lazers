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

function subtreeShape(
  node: Node,
  excluded = new Set<number>(),
  replaceName?: Node,
  foldQuotes = false,
): string {
  if (excluded.has(node.id) || isComment(node)) return ""
  if (replaceName?.id === node.id) return "name:placeholder"
  if (node.childCount === 0) {
    if (node.type === ";" || node.type === ",") return ""
    if (foldQuotes && (node.type === "'" || node.type === '"')) return "quote"
    return `${node.type}:${JSON.stringify(node.text)}`
  }
  const children = node.children
    .filter((child): child is Node => child !== null)
    .map((child) => subtreeShape(child, excluded, replaceName, foldQuotes))
    .filter(Boolean)
  return `(${node.type} ${children.join(" ")})`
}

function subtreeShapeUntil(node: Node, endIndex: number, foldQuotes: boolean): string {
  if (node.startIndex >= endIndex || isComment(node)) return ""
  if (node.endIndex <= endIndex) return subtreeShape(node, new Set(), undefined, foldQuotes)
  if (node.childCount === 0)
    return `${node.type}:${JSON.stringify(node.text.slice(0, endIndex - node.startIndex))}`
  const children = node.children
    .filter((child): child is Node => child !== null)
    .map((child) => subtreeShapeUntil(child, endIndex, foldQuotes))
    .filter(Boolean)
  return `(${node.type} ${children.join(" ")})`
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
