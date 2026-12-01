import { fingerprint } from "../../identity.ts"
import type { Node } from "web-tree-sitter"
import type { CodeReviewSymbol } from "./contract.ts"
import { safeQualifiedName, safeSignature, safeSymbolName } from "./privacy.ts"
import { normalizedContent, ownText, rangeOf, sha, signatureHash } from "./extractor/hashing.ts"
import type { Declaration } from "./extractor/shared.ts"
import { extractPythonDeclarations } from "./extractor/python.ts"
import { extractRustDeclarations } from "./extractor/rust.ts"
import { extractTypeScriptDeclarations } from "./extractor/typescript.ts"
import type { InternalSymbolFact } from "./worker-protocol.ts"

const MAX_SYMBOLS = 10_000

const declarationExtractors: Record<string, (root: Node) => Declaration[]> = {
  typescript: extractTypeScriptDeclarations,
  tsx: extractTypeScriptDeclarations,
  javascript: extractTypeScriptDeclarations,
  rust: extractRustDeclarations,
  python: extractPythonDeclarations,
}

function declarationsFor(root: Node, grammar: string): Declaration[] {
  return declarationExtractors[grammar]?.(root) ?? []
}

export function extractSymbols(
  root: Node,
  source: string,
  grammar: string,
  indexID: string,
  includeExportSyntax = false,
): { facts: InternalSymbolFact[]; exportSyntaxIncomplete?: true } {
  const declarations = declarationsFor(root, grammar)
  const output: InternalSymbolFact[] = []
  const parentIDs = new Map<Declaration, string>()
  const representedExports = new Set<number>()
  const foldQuotes =
    grammar === "typescript" ||
    grammar === "tsx" ||
    grammar === "javascript" ||
    grammar === "python"

  const symbolFor = (
    declaration: Declaration,
    parent: Declaration | undefined,
    ordinal: number,
  ): CodeReviewSymbol => {
    const name = safeSymbolName(declaration.name)
    const qualifiedName = safeQualifiedName(declaration.qualifiedName)
    return {
      id: fingerprint({ indexID, ordinal, kind: declaration.kind, qualifiedName }),
      name,
      qualifiedName,
      kind: declaration.kind,
      range: rangeOf(declaration.rangeStart, declaration.node),
      signature: safeSignature(signatureText(source, declaration)),
      parent: parentIDFor(parent, parentIDs),
      contentHash: sha(normalizedContent(declaration, new Set(), undefined, foldQuotes)),
      textHash: sha(source.slice(declaration.rangeStart.startIndex, declaration.node.endIndex)),
    }
  }

  const visit = (items: readonly Declaration[], parent: Declaration | undefined) => {
    const occurrences = new Map<string, number>()
    for (const declaration of items) {
      assertSymbolCapacity(output)
      const occurrence = recordOccurrence(occurrences, declaration)
      const symbol = symbolFor(declaration, parent, output.length)
      const fact = factFor(source, declaration, symbol, occurrence, foldQuotes)
      if (includeExportSyntax && parent === undefined) {
        const owner = exportOwner(declaration.node)
        if (owner) {
          representedExports.add(owner.id)
          fact.exportSyntax = exportSyntaxFor(owner, declaration.kind)
        }
      }
      output.push(fact)
      parentIDs.set(declaration, symbol.id)
      visit(declaration.children, declaration)
    }
  }
  visit(declarations, undefined)
  return {
    facts: output,
    ...(includeExportSyntax &&
    root.namedChildren.some((node) => missingExportSyntax(node, representedExports))
      ? { exportSyntaxIncomplete: true }
      : {}),
  }
}

function exportOwner(node: Node): Node | undefined {
  let owner: Node | null = node
  while (owner && owner.parent?.type !== "program") owner = owner.parent
  return owner?.type === "export_statement" ? owner : undefined
}

function missingExportSyntax(node: Node | null, represented: ReadonlySet<number>): boolean {
  if (node?.type !== "export_statement") return false
  const declaration = node.childForFieldName("declaration")
  const emptyClause = node.namedChildren.some(
    (child) => child?.type === "export_clause" && child.namedChildCount === 0,
  )
  if (!represented.has(node.id)) return !emptyClause
  // The symbol extractor intentionally models identifier bindings only.
  return (
    declaration?.namedChildren.some(
      (child) =>
        child?.type === "variable_declarator" &&
        child.childForFieldName("name")?.type !== "identifier",
    ) ?? false
  )
}

function exportSyntaxFor(
  owner: Node,
  kind: Declaration["kind"],
): NonNullable<InternalSymbolFact["exportSyntax"]> {
  if (owner.children.some((child) => child?.type === "default")) return "default"
  if (kind === "export" && owner.children.some((child) => child?.type === "*")) return "star"
  return "named"
}

function assertSymbolCapacity(output: readonly InternalSymbolFact[]) {
  if (output.length >= MAX_SYMBOLS) throw new Error("symbol capacity exceeded")
}

function recordOccurrence(occurrences: Map<string, number>, declaration: Declaration): number {
  const group = `${declaration.kind}\0${safeQualifiedName(declaration.qualifiedName)}`
  const occurrence = occurrences.get(group) ?? 0
  occurrences.set(group, occurrence + 1)
  return occurrence
}

function parentIDFor(
  parent: Declaration | undefined,
  parentIDs: ReadonlyMap<Declaration, string>,
): string | null {
  return parent ? (parentIDs.get(parent) ?? null) : null
}

function signatureText(source: string, declaration: Declaration): string | null {
  return declaration.signatureEnd
    ? source.slice(declaration.rangeStart.startIndex, declaration.signatureEnd.endIndex)
    : null
}

function excludedChildNodes(declaration: Declaration): Set<number> {
  return new Set(
    declaration.children.flatMap((child) => [
      child.node.id,
      child.rangeStart.id,
      ...(child.contentNodes ?? []).map((node) => node.id),
    ]),
  )
}

function factFor(
  source: string,
  declaration: Declaration,
  symbol: CodeReviewSymbol,
  occurrence: number,
  foldQuotes: boolean,
): InternalSymbolFact {
  const excluded = excludedChildNodes(declaration)
  return {
    symbol,
    occurrence,
    ownHash: sha(normalizedContent(declaration, excluded, undefined, foldQuotes)),
    shapeHash: sha(normalizedContent(declaration, excluded, declaration.nameNode, foldQuotes)),
    signatureHash: signatureHash(declaration, foldQuotes),
    ownTextHash: sha(ownText(source, declaration)),
  }
}
