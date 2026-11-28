import type { Node } from "web-tree-sitter"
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

function implItem(item: Node, prefix: string): Declaration | undefined {
  const type = compact(item.childForFieldName("type"))
  if (!type) return undefined
  const trait = compact(item.childForFieldName("trait"))
  const name = trait ? `<${type} as ${trait}>` : type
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
  if (
    ["struct_item", "enum_item", "union_item", "type_item", "associated_type"].includes(item.type)
  )
    return { ...base(item), name, qualifiedName, kind: "type", nameNode }
  if (item.type === "const_item" || item.type === "static_item")
    return { ...base(item), name, qualifiedName, kind: "const", nameNode }
  if (item.type !== "mod_item") return undefined
  const children: Declaration[] = []
  const body = item.childForFieldName("body")
  if (body) items(body, `${qualifiedName}::`, undefined, children)
  return { ...base(item), name, qualifiedName, kind: "module", nameNode, children }
}

function itemDeclaration(item: Node, prefix: string, owner?: string): Declaration | undefined {
  const nameNode = item.childForFieldName("name")
  if ((item.type === "function_item" || item.type === "function_signature_item") && nameNode)
    return functionItem(item, nameNode, prefix, owner)
  if (item.type === "impl_item") return implItem(item, prefix)
  if (item.type === "trait_item" && nameNode) return traitItem(item, nameNode, prefix)
  return nameNode ? namedItem(item, nameNode, prefix, owner) : undefined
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
