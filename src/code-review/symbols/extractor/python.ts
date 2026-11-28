import type { Node } from "web-tree-sitter"
import { lastBefore, named, text } from "./shared.ts"
import type { Declaration } from "./shared.ts"

type Scope = "module" | "class" | "function"

function kindFor(node: Node, scope: Scope): Declaration["kind"] {
  if (node.type === "class_definition") return "class"
  if (scope === "class") return "method"
  return "function"
}

function signatureOf(node: Node, body: Node | null): Pick<Declaration, "signatureEnd"> {
  return body ? { signatureEnd: lastBefore(node, body) } : {}
}

function definition(
  statement: Node,
  node: Node,
  nameNode: Node,
  prefix: string,
  scope: Scope,
): Declaration {
  const name = text(nameNode)
  const qualifiedName = prefix + name
  const body = node.childForFieldName("body")
  const children: Declaration[] = []
  if (body)
    statements(
      body,
      `${qualifiedName}.`,
      node.type === "class_definition" ? "class" : "function",
      children,
    )
  return {
    name,
    qualifiedName,
    kind: kindFor(node, scope),
    node: statement,
    rangeStart: statement,
    nameNode,
    ...signatureOf(node, body),
    children,
  }
}

function assignmentLeft(assignment: Node | undefined): Node | undefined {
  if (assignment?.type !== "assignment") return undefined
  return assignment.childForFieldName("left") ?? undefined
}

function assignmentTarget(statement: Node): Node | undefined {
  const left = assignmentLeft(named(statement)[0])
  return left?.type === "identifier" ? left : undefined
}

function assignedConstant(statement: Node, prefix: string): Declaration | undefined {
  const left = assignmentTarget(statement)
  if (!left) return undefined
  const name = text(left)
  return {
    name,
    qualifiedName: prefix + name,
    kind: "const",
    node: statement,
    rangeStart: statement,
    nameNode: left,
    children: [],
  }
}

function typeAlias(statement: Node, node: Node, prefix: string): Declaration | undefined {
  if (node.type !== "type_alias_statement") return undefined
  const identifier = node.childForFieldName("left")?.descendantsOfType("identifier")[0]
  if (!identifier) return undefined
  const name = text(identifier)
  return {
    name,
    qualifiedName: prefix + name,
    kind: "type",
    node: statement,
    rangeStart: statement,
    nameNode: identifier,
    children: [],
  }
}

function nestedStatements(statement: Node, prefix: string, scope: Scope, out: Declaration[]) {
  for (const child of named(statement)) {
    if (child.type === "block") {
      statements(child, prefix, scope, out)
    } else alternativeBlocks(child, prefix, scope, out)
  }
}

const ALTERNATIVE_CLAUSES = new Set([
  "elif_clause",
  "else_clause",
  "except_clause",
  "finally_clause",
  "case_clause",
])

function alternativeBlocks(child: Node, prefix: string, scope: Scope, out: Declaration[]) {
  if (!ALTERNATIVE_CLAUSES.has(child.type)) return
  for (const suite of named(child)) {
    if (suite.type === "block") statements(suite, prefix, scope, out)
  }
}

function statementDeclaration(
  statement: Node,
  node: Node,
  prefix: string,
  scope: Scope,
): Declaration | undefined {
  const declared = definitionDeclaration(statement, node, prefix, scope)
  if (declared) return declared
  if (scope !== "function" && statement.type === "expression_statement")
    return assignedConstant(statement, prefix)
  return typeAlias(statement, node, prefix)
}

function definitionDeclaration(
  statement: Node,
  node: Node,
  prefix: string,
  scope: Scope,
): Declaration | undefined {
  const nameNode = node.childForFieldName("name")
  if (!nameNode || !DEFINITION_TYPES.has(node.type)) return undefined
  return definition(statement, node, nameNode, prefix, scope)
}

const DEFINITION_TYPES = new Set(["function_definition", "class_definition"])

function statementNode(statement: Node): Node | null {
  return statement.type === "decorated_definition"
    ? statement.childForFieldName("definition")
    : statement
}

function visitStatement(statement: Node, prefix: string, scope: Scope, out: Declaration[]) {
  const node = statementNode(statement)
  if (!node) return
  const declaration = statementDeclaration(statement, node, prefix, scope)
  if (declaration) out.push(declaration)
  else nestedStatements(statement, prefix, scope, out)
}

function statements(root: Node, prefix: string, scope: Scope, out: Declaration[]): void {
  for (const statement of named(root)) visitStatement(statement, prefix, scope, out)
}

export function extractPythonDeclarations(root: Node): Declaration[] {
  const declarations: Declaration[] = []
  statements(root, "", "module", declarations)
  return declarations
}
