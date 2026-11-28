import type { Node } from "web-tree-sitter"
import { lastBefore, named, text } from "./shared.ts"
import type { Declaration } from "./shared.ts"

type Scope = "module" | "class" | "function"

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
  const isClass = node.type === "class_definition"
  const children: Declaration[] = []
  if (body) statements(body, `${qualifiedName}.`, isClass ? "class" : "function", children)
  return {
    name,
    qualifiedName,
    kind: isClass ? "class" : scope === "class" ? "method" : "function",
    node: statement,
    rangeStart: statement,
    nameNode,
    ...(body ? { signatureEnd: lastBefore(node, body) } : {}),
    children,
  }
}

function assignedConstant(statement: Node, prefix: string): Declaration | undefined {
  const assignment = named(statement)[0]
  const left = assignment?.type === "assignment" ? assignment.childForFieldName("left") : null
  if (left?.type !== "identifier") return undefined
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
    } else if (
      ["elif_clause", "else_clause", "except_clause", "finally_clause", "case_clause"].includes(
        child.type,
      )
    ) {
      for (const suite of named(child)) {
        if (suite.type === "block") statements(suite, prefix, scope, out)
      }
    }
  }
}

function statementDeclaration(
  statement: Node,
  node: Node,
  prefix: string,
  scope: Scope,
): Declaration | undefined {
  const nameNode = node.childForFieldName("name")
  if ((node.type === "function_definition" || node.type === "class_definition") && nameNode)
    return definition(statement, node, nameNode, prefix, scope)
  if (scope !== "function" && statement.type === "expression_statement")
    return assignedConstant(statement, prefix)
  return typeAlias(statement, node, prefix)
}

function statements(root: Node, prefix: string, scope: Scope, out: Declaration[]): void {
  for (const statement of named(root)) {
    const node =
      statement.type === "decorated_definition"
        ? statement.childForFieldName("definition")
        : statement
    if (!node) continue
    const declaration = statementDeclaration(statement, node, prefix, scope)
    if (declaration) out.push(declaration)
    else nestedStatements(statement, prefix, scope, out)
  }
}

export function extractPythonDeclarations(root: Node): Declaration[] {
  const declarations: Declaration[] = []
  statements(root, "", "module", declarations)
  return declarations
}
