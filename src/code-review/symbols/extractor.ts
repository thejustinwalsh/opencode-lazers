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

function declarationsFor(root: Node, grammar: string): Declaration[] {
  if (grammar === "typescript" || grammar === "tsx" || grammar === "javascript")
    return extractTypeScriptDeclarations(root)
  if (grammar === "rust") return extractRustDeclarations(root)
  if (grammar === "python") return extractPythonDeclarations(root)
  return []
}

export function extractSymbols(
  root: Node,
  source: string,
  grammar: string,
  indexID: string,
): InternalSymbolFact[] {
  const declarations = declarationsFor(root, grammar)
  const output: InternalSymbolFact[] = []
  const parentIDs = new Map<Declaration, string>()
  const foldQuotes = grammar === "typescript" || grammar === "tsx" || grammar === "javascript"

  const visit = (items: readonly Declaration[], parent: Declaration | undefined) => {
    const occurrences = new Map<string, number>()
    for (const declaration of items) {
      if (output.length >= MAX_SYMBOLS) throw new Error("symbol capacity exceeded")
      const rawName = safeSymbolName(declaration.name)
      const rawQualifiedName = safeQualifiedName(declaration.qualifiedName)
      const group = `${declaration.kind}\0${rawQualifiedName}`
      const occurrence = occurrences.get(group) ?? 0
      occurrences.set(group, occurrence + 1)
      const ordinal = output.length
      const id = fingerprint({
        indexID,
        ordinal,
        kind: declaration.kind,
        qualifiedName: rawQualifiedName,
      })
      const publicParent = parent ? (parentIDs.get(parent) ?? null) : null
      const symbol: CodeReviewSymbol = {
        id,
        name: rawName,
        qualifiedName: rawQualifiedName,
        kind: declaration.kind,
        range: rangeOf(declaration.rangeStart, declaration.node),
        signature: safeSignature(
          declaration.signatureEnd
            ? source.slice(declaration.rangeStart.startIndex, declaration.signatureEnd.endIndex)
            : null,
        ),
        parent: publicParent,
        contentHash: sha(normalizedContent(declaration, new Set(), undefined, foldQuotes)),
        textHash: sha(source.slice(declaration.rangeStart.startIndex, declaration.node.endIndex)),
      }
      const excluded = new Set(
        declaration.children.flatMap((child) => [
          child.node.id,
          child.rangeStart.id,
          ...(child.contentNodes ?? []).map((node) => node.id),
        ]),
      )
      const ownNormalized = normalizedContent(declaration, excluded, undefined, foldQuotes)
      const shapeNormalized = normalizedContent(
        declaration,
        excluded,
        declaration.nameNode,
        foldQuotes,
      )
      output.push({
        symbol,
        occurrence,
        ownHash: sha(ownNormalized),
        shapeHash: sha(shapeNormalized),
        signatureHash: signatureHash(declaration, foldQuotes),
        ownTextHash: sha(ownText(source, declaration)),
      })
      parentIDs.set(declaration, id)
      visit(declaration.children, declaration)
    }
  }
  visit(declarations, undefined)
  return output
}
