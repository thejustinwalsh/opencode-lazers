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
  const value = functionFieldValue(member)
  if (!value) return undefined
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

const FIELD_TYPES = new Set(["public_field_definition", "field_definition"])

function functionFieldValue(member: Node): Node | null {
  if (!FIELD_TYPES.has(member.type)) return null
  const value = member.childForFieldName("value")
  return value && FUNCTION_VALUES.has(value.type) ? value : null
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

function variableName(declarator: Node): Node | undefined {
  const name = declarator.childForFieldName("name")
  return name?.type === "identifier" ? name : undefined
}

function variableKind(value: Node | null): CodeReviewSymbol["kind"] {
  return value && FUNCTION_VALUES.has(value.type) ? "function" : "const"
}

function variableChildren(body: Node | null, prefix: string, name: string): Declaration[] {
  const children: Declaration[] = []
  if (body) statements(body, `${prefix}${name}.`, children)
  return children
}

function variableSignature(value: Node | null, body: Node | null) {
  return value && body ? { signatureEnd: lastBefore(value, body) } : {}
}

function variableFor(
  outer: Node,
  prefix: string,
  single: boolean,
  declarator: Node,
  header: readonly Node[],
): Declaration | undefined {
  const nameNode = variableName(declarator)
  if (!nameNode) return undefined
  const value = declarator.childForFieldName("value")
  const body = value?.childForFieldName("body") ?? null
  const name = text(nameNode)
  const target = single ? outer : declarator
  return {
    name,
    qualifiedName: prefix + name,
    kind: variableKind(value),
    node: target,
    rangeStart: target,
    contentNodes: [...header, declarator],
    nameNode,
    ...variableSignature(value, body),
    children: variableChildren(body, prefix, name),
  }
}

// Keep the shared declaration modifiers in each binding's hash, but not in its
// displayed range or the hashes of its unrelated siblings.
function bindingHeader(first: Node, outer: Node): Node[] {
  const header: Node[] = []
  for (let child = first; child.id !== outer.id;) {
    const parent = child.parent
    if (!parent) break
    const preceding = parent.children.filter(
      (sibling): sibling is Node => sibling !== null && sibling.endIndex <= child.startIndex,
    )
    header.unshift(...preceding)
    child = parent
  }
  return header
}

function variableDeclaration(
  outer: Node,
  prefix: string,
  declarators: readonly Node[],
): Declaration[] {
  const first = declarators[0]
  if (!first) return []
  const header = bindingHeader(first, outer)
  const declarations: Declaration[] = []
  for (const declarator of declarators) {
    const declaration = variableFor(outer, prefix, declarators.length === 1, declarator, header)
    if (declaration) declarations.push(declaration)
  }
  return declarations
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

const NESTED_DECLARATION_TYPES = new Set(["ambient_declaration", "expression_statement"])

function isNestedDeclaration(node: Node, inner: Node | undefined): inner is Node {
  return (
    inner !== undefined && (node.type === "ambient_declaration" || inner.type === "internal_module")
  )
}

function nestedDeclaration(node: Node, outer: Node, prefix: string, out: Declaration[]) {
  if (!NESTED_DECLARATION_TYPES.has(node.type)) return
  const inner = named(node)[0]
  if (isNestedDeclaration(node, inner)) declaration(inner, outer, prefix, out)
}

type NamedDeclarationBuilder = (node: Node, outer: Node, prefix: string, name: Node) => Declaration

const NAMED_DECLARATION_BUILDERS = new Map<string, NamedDeclarationBuilder>([
  ...[...FUNCTION_TYPES].map((type): [string, NamedDeclarationBuilder] => [
    type,
    functionDeclaration,
  ]),
  ...[...CLASS_TYPES].map((type): [string, NamedDeclarationBuilder] => [type, classDeclaration]),
  ...[...TYPE_TYPES].map((type): [string, NamedDeclarationBuilder] => [type, typeDeclaration]),
  ...[...MODULE_TYPES].map((type): [string, NamedDeclarationBuilder] => [type, moduleDeclaration]),
])

function namedDeclaration(node: Node, outer: Node, prefix: string, out: Declaration[]): boolean {
  const builder = NAMED_DECLARATION_BUILDERS.get(node.type)
  const nameNode = node.childForFieldName("name")
  if (!builder || !nameNode) return false
  out.push(builder(node, outer, prefix, nameNode))
  return true
}

function declaration(node: Node, outer: Node, prefix: string, out: Declaration[]): void {
  if (VARIABLE_TYPES.has(node.type)) {
    const declarators = named(node).filter((child) => child.type === "variable_declarator")
    out.push(...variableDeclaration(outer, prefix, declarators))
    return
  }
  if (!namedDeclaration(node, outer, prefix, out)) nestedDeclaration(node, outer, prefix, out)
}

function defaultKind(value: Node): CodeReviewSymbol["kind"] {
  if (FUNCTION_VALUES.has(value.type)) return "function"
  if (value.type === "class" || value.type === "class_declaration") return "class"
  return "export"
}

function defaultChildren(kind: CodeReviewSymbol["kind"], body: Node | null, prefix: string) {
  if (kind === "class") return methodsOfClass(body, `${prefix}default`)
  if (kind === "function" && body) return nestedDeclarations(body, `${prefix}default`)
  return []
}

function defaultSignature(kind: CodeReviewSymbol["kind"], value: Node, body: Node | null) {
  return body && (kind === "function" || kind === "class")
    ? { signatureEnd: lastBefore(value, body) }
    : {}
}

function defaultExport(node: Node, prefix: string, value: Node): Declaration {
  const kind = defaultKind(value)
  const body = value.childForFieldName("body")
  return {
    name: "default",
    qualifiedName: `${prefix}default`,
    kind,
    node,
    rangeStart: node,
    ...defaultSignature(kind, value, body),
    children: defaultChildren(kind, body, prefix),
  }
}

function exportTarget(node: Node, specifiers: readonly Node[], specifier: Node): Node {
  return specifiers.length === 1 ? node : specifier
}

function exportContent(
  node: Node,
  target: Node,
  source: Node | undefined,
): Pick<Declaration, "contentNodes"> {
  return source && target.id !== node.id ? { contentNodes: [target, source] } : {}
}

function exportSpecifier(
  node: Node,
  prefix: string,
  source: Node | undefined,
  specifiers: readonly Node[],
  specifier: Node,
): Declaration | undefined {
  const nameNode = specifier.childForFieldName("alias") ?? specifier.childForFieldName("name")
  if (!nameNode) return undefined
  const target = exportTarget(node, specifiers, specifier)
  return {
    name: text(nameNode),
    qualifiedName: prefix + text(nameNode),
    kind: "export",
    node: target,
    rangeStart: target,
    ...exportContent(node, target, source),
    nameNode,
    children: [],
  }
}

function exportClause(node: Node, prefix: string, source?: Node): Declaration[] | undefined {
  const clause = named(node).find((child) => child.type === "export_clause")
  if (!clause) return undefined
  const specifiers = named(clause).filter((child) => child.type === "export_specifier")
  const declarations: Declaration[] = []
  for (const specifier of specifiers) {
    const declaration = exportSpecifier(node, prefix, source, specifiers, specifier)
    if (declaration) declarations.push(declaration)
  }
  return declarations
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

function declarationOrValueExport(node: Node, prefix: string): Declaration[] | undefined {
  const declarationNode = node.childForFieldName("declaration")
  if (declarationNode) {
    const out: Declaration[] = []
    declaration(declarationNode, node, prefix, out)
    return out
  }
  const value = node.childForFieldName("value")
  return value ? [defaultExport(node, prefix, value)] : undefined
}

function clauseOrSourceExport(node: Node, prefix: string): Declaration[] {
  const source = node.childForFieldName("source")
  const clause = exportClause(node, prefix, source ?? undefined)
  return clause && clause.length > 0 ? clause : sourceExport(node, prefix, source ?? undefined)
}

function sourceExport(node: Node, prefix: string, source: Node | undefined): Declaration[] {
  const declaration = source ? reExport(node, prefix, source) : undefined
  return declaration ? [declaration] : []
}

function exported(node: Node, prefix: string, out: Declaration[]): void {
  out.push(...(declarationOrValueExport(node, prefix) ?? clauseOrSourceExport(node, prefix)))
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
