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

export function lastBefore(node: Node, body: Node): Node {
  let last: Node | undefined
  for (const child of node.children) {
    if (!child) continue
    if (child.id === body.id) break
    if (child.type !== "=>" && child.type !== "=" && !isComment(child)) last = child
  }
  return last ?? node
}
