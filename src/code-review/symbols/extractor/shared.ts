import type { Node } from "web-tree-sitter"
import type { CodeReviewSymbol } from "../contract.ts"

export type Declaration = {
  name: string
  qualifiedName: string
  kind: CodeReviewSymbol["kind"]
  node: Node
  rangeStart: Node
  contentNodes?: readonly Node[]
  nameNode?: Node
  signatureEnd?: Node
  children: Declaration[]
}

export const named = (node: Node): Node[] =>
  node.namedChildren.filter((child): child is Node => child !== null)
export const text = (node: Node | null | undefined): string => node?.text ?? ""
export const compact = (node: Node | null | undefined): string => text(node).replace(/\s+/g, "")
export const isComment = (node: Node): boolean =>
  node.type === "comment" || node.type.endsWith("_comment")

function signaturePart(child: Node | null): child is Node {
  return child !== null && child.type !== "=>" && child.type !== "=" && !isComment(child)
}

export function lastBefore(node: Node, body: Node): Node {
  const boundary = node.children.findIndex((child) => child?.id === body.id)
  const candidates = boundary < 0 ? node.children : node.children.slice(0, boundary)
  return candidates.findLast(signaturePart) ?? node
}
