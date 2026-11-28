import type { Node } from "web-tree-sitter"
import type { CodeReviewSymbol } from "../contract.ts"
import { compact, isComment, lastBefore, named, text } from "./shared.ts"
import type { Declaration } from "./shared.ts"

function attributes(item: Node): Node[] {
  const output: Node[] = []
  for (
    let previous = item.previousNamedSibling;
    previous;
    previous = previous.previousNamedSibling
  ) {
    if (previous.type === "attribute_item") output.unshift(previous)
    else if (!isComment(previous)) break
  }
  return output
}

function base(item: Node): Pick<Declaration, "node" | "rangeStart" | "contentNodes" | "children"> {
  const itemAttributes = attributes(item)
  return {
    node: item,
    rangeStart: itemAttributes[0] ?? item,
    contentNodes: [...itemAttributes, item],
    children: [],
  }
}

function qualify(name: string, prefix: string, owner?: string): string {
  return owner ? `${owner}::${name}` : prefix + name
}

function functionItem(item: Node, nameNode: Node, prefix: string, owner?: string): Declaration {
  const name = text(nameNode)
  const body = item.childForFieldName("body")
  const qualifiedName = qualify(name, prefix, owner)
  const children: Declaration[] = []
  if (body) items(body, `${qualifiedName}::`, undefined, children)
  return {
    ...base(item),
    name,
    qualifiedName,
    kind: owner ? "method" : "function",
    nameNode,
    signatureEnd: body ? lastBefore(item, body) : item,
    children,
  }
}

function implQualifiedName(type: string, trait: string): string {
  return trait ? `<${type} as ${trait}>` : type
}

function implItem(item: Node, prefix: string): Declaration | undefined {
  const type = compact(item.childForFieldName("type"))
  if (!type) return undefined
  const trait = compact(item.childForFieldName("trait"))
  const name = implQualifiedName(type, trait)
  const qualifiedName = prefix + name
  const children: Declaration[] = []
  const body = item.childForFieldName("body")
  if (body) items(body, prefix, qualifiedName, children)
  return {
    ...base(item),
    name,
    qualifiedName,
    kind: "impl",
    ...(body ? { signatureEnd: lastBefore(item, body) } : {}),
    children,
  }
}

function traitItem(item: Node, nameNode: Node, prefix: string): Declaration {
  const name = text(nameNode)
  const qualifiedName = prefix + name
  const children: Declaration[] = []
  const body = item.childForFieldName("body")
  if (body) items(body, prefix, qualifiedName, children)
  return {
    ...base(item),
    name,
    qualifiedName,
    kind: "trait",
    nameNode,
    ...(body ? { signatureEnd: lastBefore(item, body) } : {}),
    children,
  }
}

function namedItem(
  item: Node,
  nameNode: Node,
  prefix: string,
  owner?: string,
): Declaration | undefined {
  const name = text(nameNode)
  const qualifiedName = qualify(name, prefix, owner)
  const kind = NAMED_ITEM_KINDS.get(item.type)
  if (kind) return { ...base(item), name, qualifiedName, kind, nameNode }
  if (item.type !== "mod_item") return undefined
  const children: Declaration[] = []
  const body = item.childForFieldName("body")
  if (body) items(body, `${qualifiedName}::`, undefined, children)
  return { ...base(item), name, qualifiedName, kind: "module", nameNode, children }
}

const NAMED_ITEM_KINDS = new Map<string, CodeReviewSymbol["kind"]>([
  ...["struct_item", "enum_item", "union_item", "type_item", "associated_type"].map(
    (type): [string, CodeReviewSymbol["kind"]] => [type, "type"],
  ),
  ["const_item", "const"],
  ["static_item", "const"],
])

function namedItemDeclaration(
  item: Node,
  prefix: string,
  owner: string | undefined,
): Declaration | undefined {
  const nameNode = item.childForFieldName("name")
  return nameNode ? namedItem(item, nameNode, prefix, owner) : undefined
}

function traitItemDeclaration(item: Node, prefix: string): Declaration | undefined {
  const nameNode = item.childForFieldName("name")
  return nameNode ? traitItem(item, nameNode, prefix) : undefined
}

function functionItemDeclaration(
  item: Node,
  prefix: string,
  owner: string | undefined,
): Declaration | undefined {
  const nameNode = item.childForFieldName("name")
  return nameNode ? functionItem(item, nameNode, prefix, owner) : undefined
}

const ITEM_HANDLERS = new Map<
  string,
  (item: Node, prefix: string, owner: string | undefined) => Declaration | undefined
>([
  ["function_item", functionItemDeclaration],
  ["function_signature_item", functionItemDeclaration],
  ["impl_item", (item, prefix) => implItem(item, prefix)],
  ["trait_item", traitItemDeclaration],
  ...[...NAMED_ITEM_KINDS.keys(), "mod_item"].map(
    (
      type,
    ): [
      string,
      (item: Node, prefix: string, owner: string | undefined) => Declaration | undefined,
    ] => [type, namedItemDeclaration],
  ),
])

function itemDeclaration(item: Node, prefix: string, owner?: string): Declaration | undefined {
  return ITEM_HANDLERS.get(item.type)?.(item, prefix, owner)
}

function items(container: Node, prefix: string, owner: string | undefined, out: Declaration[]) {
  for (const item of named(container)) {
    const declaration = itemDeclaration(item, prefix, owner)
    if (declaration) out.push(declaration)
  }
}

export function extractRustDeclarations(root: Node): Declaration[] {
  const declarations: Declaration[] = []
  items(root, "", undefined, declarations)
  return declarations
}
