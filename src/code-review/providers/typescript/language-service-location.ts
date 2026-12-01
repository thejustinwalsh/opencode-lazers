import { createHash } from "node:crypto"
import ts from "typescript-ls"
import type { TypeScriptSurfaceRange } from "./types.ts"

export interface DeclarationIdentity {
  name: string
  qualifiedName: string
  kind: string
  hash: string
}

export function rangeAt(
  source: ts.SourceFile,
  start: number,
  length: number,
): TypeScriptSurfaceRange {
  const from = source.getLineAndCharacterOfPosition(start)
  const to = source.getLineAndCharacterOfPosition(start + length)
  return {
    startLine: from.line + 1,
    startCol: from.character,
    endLine: to.line + 1,
    endCol: to.character,
  }
}

export function nodeAtPosition(source: ts.SourceFile, position: number): ts.Node {
  let current: ts.Node = source
  for (;;) {
    let next: ts.Node | undefined
    ts.forEachChild(current, (child) => {
      if (!next && child.getStart(source) <= position && position < child.getEnd()) next = child
    })
    if (!next) return current
    current = next
  }
}

const DECLARATION_KINDS: readonly ts.SyntaxKind[] = [
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.Constructor,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
  ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.ClassExpression,
  ts.SyntaxKind.InterfaceDeclaration,
  ts.SyntaxKind.TypeAliasDeclaration,
  ts.SyntaxKind.EnumDeclaration,
  ts.SyntaxKind.ModuleDeclaration,
  ts.SyntaxKind.VariableDeclaration,
]

function isDeclaration(node: ts.Node): node is ts.Declaration {
  return DECLARATION_KINDS.includes(node.kind)
}

function nodeName(node: ts.Declaration): string | undefined {
  const name = (node as ts.NamedDeclaration).name
  return name && ts.isIdentifier(name) ? name.text : undefined
}

function hashNode(node: ts.Node, source: ts.SourceFile): string {
  return createHash("sha256").update(node.getText(source)).digest("hex")
}

export function declarationAt(source: ts.SourceFile, start: number): DeclarationIdentity {
  const token = nodeAtPosition(source, start)
  const declarations: ts.Declaration[] = []
  for (let current: ts.Node | undefined = token; current; current = current.parent)
    if (isDeclaration(current)) declarations.push(current)
  const nearest = declarations.find((declaration) => nodeName(declaration) !== undefined)
  if (!nearest) return { name: "<module>", qualifiedName: "<module>", kind: "module", hash: "" }
  const names = declarations
    .map(nodeName)
    .filter((name): name is string => name !== undefined)
    .reverse()
  const name = nodeName(nearest) ?? names.at(-1) ?? "<anonymous>"
  return {
    name,
    qualifiedName: names.join(".") || name,
    kind: ts.SyntaxKind[nearest.kind] ?? "unknown",
    hash: hashNode(nearest, source),
  }
}

export function sourceDeclaration(
  source: ts.SourceFile,
  qualifiedName: string,
): DeclarationIdentity | undefined {
  let found: DeclarationIdentity | undefined
  function visit(node: ts.Node, prefix: string[]): void {
    if (found) return
    if (isDeclaration(node)) {
      const name = nodeName(node)
      const current = name ? [...prefix, name] : prefix
      const identity = {
        name: name ?? "<anonymous>",
        qualifiedName: current.join(".") || "<module>",
        kind: ts.SyntaxKind[node.kind] ?? "unknown",
        hash: hashNode(node, source),
      }
      if (identity.qualifiedName === qualifiedName) {
        found = identity
        return
      }
      ts.forEachChild(node, (child) => visit(child, current))
      return
    }
    ts.forEachChild(node, (child) => visit(child, prefix))
  }
  visit(source, [])
  return found
}
