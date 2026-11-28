import type { Node } from "web-tree-sitter"
import type { CodeReviewSymbol } from "../contract.ts"
import { lastBefore, named, text } from "./shared.ts"
import type { Declaration } from "./shared.ts"

const METHOD_TYPES = new Set(["method_definition", "abstract_method_signature", "method_signature"])
const FUNCTION_TYPES = new Set([
  "function_declaration",
  "generator_function_declaration",
  "function_signature",
])
const CLASS_TYPES = new Set(["class_declaration", "abstract_class_declaration", "class"])
const TYPE_TYPES = new Set(["interface_declaration", "type_alias_declaration", "enum_declaration"])
const FUNCTION_VALUES = new Set(["arrow_function", "function_expression", "generator_function"])
const BLOCK_TYPES = new Set(["statement_block", "switch_body"])
const VARIABLE_TYPES = new Set(["lexical_declaration", "variable_declaration"])
const MODULE_TYPES = new Set(["internal_module", "module"])

function methodMember(member: Node, nameNode: Node, owner: string): Declaration {
  const accessor = member.children.find(
    (child) =>
      child &&
      child.endIndex <= nameNode.startIndex &&
      (child.type === "get" || child.type === "set"),
  )
  const name = accessor ? `${accessor.type} ${text(nameNode)}` : text(nameNode)
  const body = member.childForFieldName("body")
  const children: Declaration[] = []
  if (body) statements(body, `${owner}.${name}.`, children)
  return {
    name,
    qualifiedName: `${owner}.${name}`,
    kind: "method",
    node: member,
    rangeStart: member,
    nameNode,
    signatureEnd: body ? lastBefore(member, body) : member,
    children,
  }
}

function functionField(member: Node, nameNode: Node, owner: string): Declaration | undefined {
  if (member.type !== "public_field_definition" && member.type !== "field_definition")
    return undefined
  const value = member.childForFieldName("value")
  if (!value || !FUNCTION_VALUES.has(value.type)) return undefined
  const body = value.childForFieldName("body")
  const name = text(nameNode)
  const children: Declaration[] = []
  if (body) statements(body, `${owner}.${name}.`, children)
  return {
    name,
    qualifiedName: `${owner}.${name}`,
    kind: "method",
    node: member,
    rangeStart: member,
    nameNode,
    ...(body ? { signatureEnd: lastBefore(value, body) } : {}),
    children,
  }
}

function methodDeclaration(member: Node, owner: string): Declaration | undefined {
  const nameNode = member.childForFieldName("name")
  if (!nameNode) return undefined
  if (METHOD_TYPES.has(member.type)) return methodMember(member, nameNode, owner)
  return functionField(member, nameNode, owner)
}

function methodsOfClass(body: Node | null, owner: string): Declaration[] {
  if (!body) return []
  return named(body).flatMap((member) => {
    const declaration = methodDeclaration(member, owner)
    return declaration ? [declaration] : []
  })
}

function functionDeclaration(node: Node, outer: Node, prefix: string, nameNode: Node): Declaration {
  const name = text(nameNode)
  const body = node.childForFieldName("body")
  const children: Declaration[] = []
  if (body) statements(body, `${prefix}${name}.`, children)
  return {
    name,
    qualifiedName: prefix + name,
    kind: "function",
    node: outer,
    rangeStart: outer,
    nameNode,
    signatureEnd: body ? lastBefore(node, body) : node,
    children,
  }
}

function classDeclaration(node: Node, outer: Node, prefix: string, nameNode: Node): Declaration {
  const name = text(nameNode)
  const body = node.childForFieldName("body")
  return {
    name,
    qualifiedName: prefix + name,
    kind: "class",
    node: outer,
    rangeStart: outer,
    nameNode,
    ...(body ? { signatureEnd: lastBefore(node, body) } : {}),
    children: methodsOfClass(body, prefix + name),
  }
}

function typeDeclaration(node: Node, outer: Node, prefix: string, nameNode: Node): Declaration {
  const name = text(nameNode)
  return {
    name,
    qualifiedName: prefix + name,
    kind: "type",
    node: outer,
    rangeStart: outer,
    nameNode,
    children: [],
  }
}

function variableDeclaration(
  outer: Node,
  prefix: string,
  declarators: readonly Node[],
): Declaration[] {
  return declarators.flatMap((declarator) => {
    const nameNode = declarator.childForFieldName("name")
    if (!nameNode || nameNode.type !== "identifier") return []
    const value = declarator.childForFieldName("value")
    const body = value?.childForFieldName("body")
    const name = text(nameNode)
    const children: Declaration[] = []
    if (body) statements(body, `${prefix}${name}.`, children)
    const target = declarators.length === 1 ? outer : declarator
    return [
      {
        name,
        qualifiedName: prefix + name,
        kind: value && FUNCTION_VALUES.has(value.type) ? "function" : "const",
        node: target,
        rangeStart: target,
        nameNode,
        ...(value && body ? { signatureEnd: lastBefore(value, body) } : {}),
        children,
      },
    ]
  })
}

function moduleDeclaration(node: Node, outer: Node, prefix: string, nameNode: Node): Declaration {
  const name = text(nameNode)
  const qualifiedName = prefix + name
  const children: Declaration[] = []
  const body = node.childForFieldName("body")
  if (body) statements(body, `${qualifiedName}.`, children)
  return {
    name,
    qualifiedName,
    kind: "module",
    node: outer,
    rangeStart: outer,
    nameNode,
    children,
  }
}

function nestedDeclaration(node: Node, outer: Node, prefix: string, out: Declaration[]) {
  if (node.type !== "ambient_declaration" && node.type !== "expression_statement") return
  const inner = named(node)[0]
  if (inner && (node.type === "ambient_declaration" || inner.type === "internal_module"))
    declaration(inner, outer, prefix, out)
}

function declaration(node: Node, outer: Node, prefix: string, out: Declaration[]): void {
  const nameNode = node.childForFieldName("name")
  if (FUNCTION_TYPES.has(node.type) && nameNode) {
    out.push(functionDeclaration(node, outer, prefix, nameNode))
  } else if (CLASS_TYPES.has(node.type) && nameNode) {
    out.push(classDeclaration(node, outer, prefix, nameNode))
  } else if (TYPE_TYPES.has(node.type) && nameNode) {
    out.push(typeDeclaration(node, outer, prefix, nameNode))
  } else if (VARIABLE_TYPES.has(node.type)) {
    const declarators = named(node).filter((child) => child.type === "variable_declarator")
    out.push(...variableDeclaration(outer, prefix, declarators))
  } else if (MODULE_TYPES.has(node.type) && nameNode) {
    out.push(moduleDeclaration(node, outer, prefix, nameNode))
  } else {
    nestedDeclaration(node, outer, prefix, out)
  }
}

function defaultKind(value: Node): CodeReviewSymbol["kind"] {
  if (FUNCTION_VALUES.has(value.type)) return "function"
  if (value.type === "class" || value.type === "class_declaration") return "class"
  return "export"
}

function defaultExport(node: Node, prefix: string, value: Node): Declaration {
  const kind = defaultKind(value)
  const body = value.childForFieldName("body")
  const children =
    kind === "class"
      ? methodsOfClass(body, `${prefix}default`)
      : kind === "function" && body
        ? nestedDeclarations(body, `${prefix}default`)
        : []
  return {
    name: "default",
    qualifiedName: `${prefix}default`,
    kind,
    node,
    rangeStart: node,
    ...(body && (kind === "function" || kind === "class")
      ? { signatureEnd: lastBefore(value, body) }
      : {}),
    children,
  }
}

function exportClause(node: Node, prefix: string, source?: Node): Declaration[] {
  const clause = named(node).find((child) => child.type === "export_clause")
  if (!clause) return []
  const specifiers = named(clause).filter((child) => child.type === "export_specifier")
  return specifiers.flatMap((specifier) => {
    const nameNode = specifier.childForFieldName("alias") ?? specifier.childForFieldName("name")
    if (!nameNode) return []
    const target = specifiers.length === 1 ? node : specifier
    return [
      {
        name: text(nameNode),
        qualifiedName: prefix + text(nameNode),
        kind: "export" as const,
        node: target,
        rangeStart: target,
        ...(source && target.id !== node.id ? { contentNodes: [target, source] } : {}),
        nameNode,
        children: [],
      },
    ]
  })
}

function reExport(node: Node, prefix: string, source: Node): Declaration | undefined {
  const namespace = named(node).find((child) => child.type === "namespace_export")
  const name = namespace
    ? text(named(namespace)[0])
    : `* from ${text(source)
        .replace(/\s+/g, "")
        .replace(/^['"]|['"]$/g, "")}`
  return {
    name,
    qualifiedName: prefix + name,
    kind: "export",
    node,
    rangeStart: node,
    children: [],
  }
}

function exported(node: Node, prefix: string, out: Declaration[]): void {
  const declarationNode = node.childForFieldName("declaration")
  if (declarationNode) {
    declaration(declarationNode, node, prefix, out)
    return
  }
  const value = node.childForFieldName("value")
  if (value) {
    out.push(defaultExport(node, prefix, value))
    return
  }
  const source = node.childForFieldName("source")
  const clause = exportClause(node, prefix, source ?? undefined)
  if (clause.length > 0) {
    out.push(...clause)
    return
  }
  const sourceExport = source ? reExport(node, prefix, source) : undefined
  if (sourceExport) out.push(sourceExport)
}

function nestedStatementBlocks(statement: Node, prefix: string, out: Declaration[]) {
  for (const child of named(statement)) {
    if (BLOCK_TYPES.has(child.type)) statements(child, prefix, out)
  }
}

function declarationStatement(statement: Node, prefix: string, out: Declaration[]) {
  const before = out.length
  declaration(statement, statement, prefix, out)
  if (out.length === before) nestedStatementBlocks(statement, prefix, out)
}

function statements(container: Node, prefix: string, out: Declaration[]): void {
  for (const statement of named(container)) {
    if (statement.type === "export_statement") exported(statement, prefix, out)
    else declarationStatement(statement, prefix, out)
  }
}

function nestedDeclarations(body: Node, prefix: string): Declaration[] {
  const declarations: Declaration[] = []
  statements(body, `${prefix}.`, declarations)
  return declarations
}

export function extractTypeScriptDeclarations(root: Node): Declaration[] {
  const declarations: Declaration[] = []
  statements(root, "", declarations)
  return declarations
}
