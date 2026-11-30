import { SYMBOL_PRODUCER_VERSION } from "../../code-review/symbols/manifest.ts"
import { parseSymbolSource } from "../../code-review/symbols/producer.ts"
import type { InternalSymbolFact } from "../../code-review/symbols/worker-protocol.ts"
import { fingerprint } from "../../identity.ts"
import type { TaskRepository } from "../../storage.ts"
import { currentSourceFiles } from "../repo-map-store.ts"
import { readSource, validSourcePath } from "../source.ts"
import {
  SourceExpandOutputSchema,
  type SourceExpandInput,
  type SourceExpandOutput,
} from "./contract.ts"
import {
  EXPANSION_CONTEXT_CHARS,
  contentHash,
  currentRevision,
  decodeHit,
  fileFactID,
  renderCode,
  sourceIdentity,
  type Permission,
  type Principal,
} from "./model.ts"
import { ContextSourceSearchStore } from "./store.ts"

function unavailable(hitID: string, status: "stale" | "denied" | "unavailable") {
  return {
    hitID,
    status,
    source: null,
    symbol: null,
    range: null,
    parseState: null,
    code: null,
    truncated: false,
  } as const
}

function publicSymbol(symbol: InternalSymbolFact["symbol"] | null) {
  return symbol
    ? {
        id: symbol.id,
        name: symbol.name,
        qualifiedName: symbol.qualifiedName,
        kind: symbol.kind,
      }
    : null
}

function rangeFits(
  source: string,
  range: SourceExpandOutput["expansions"][number]["range"],
): boolean {
  if (!range) return false
  const lines = source.split("\n")
  const startLine = lines[range.startLine - 1]
  const endLine = lines[range.endLine - 1]
  return (
    startLine !== undefined &&
    endLine !== undefined &&
    range.startCol <= startLine.length &&
    range.endCol <= endLine.length
  )
}

export async function expandSourceHits(input: {
  root: string
  repository: TaskRepository
  store: ContextSourceSearchStore
  allow: Permission
  principal: Principal
  workspaceID: string
  args: SourceExpandInput
}): Promise<SourceExpandOutput> {
  const { root, repository, store, allow, principal, workspaceID, args } = input
  principal.signal?.throwIfAborted()
  const [sourceSelection, revision] = await Promise.all([
    currentSourceFiles(repository, root, repository.projectDirectory),
    currentRevision(root),
  ])
  const selectionID = fingerprint({
    definition: sourceSelection.definition,
    profileRevision: sourceSelection.profileRevision,
  })
  const currentPaths = new Set(sourceSelection.files.filter(validSourcePath))
  const expansions: SourceExpandOutput["expansions"] = []

  for (const hitID of args.hitIDs) {
    principal.signal?.throwIfAborted()
    const reference = decodeHit(hitID)
    if (!reference) {
      expansions.push(unavailable(hitID, "unavailable"))
      continue
    }
    if (
      reference.workspaceID !== workspaceID ||
      reference.selectionID !== selectionID ||
      reference.revision !== revision ||
      reference.producerVersion !== SYMBOL_PRODUCER_VERSION ||
      !currentPaths.has(reference.path)
    ) {
      expansions.push(unavailable(hitID, "stale"))
      continue
    }
    if (!(await allow(reference.path, principal, root))) {
      expansions.push(unavailable(hitID, "denied"))
      continue
    }

    let sourceText: string
    try {
      sourceText = await readSource(root, reference.path)
    } catch {
      principal.signal?.throwIfAborted()
      expansions.push(unavailable(hitID, "stale"))
      continue
    }
    const hash = contentHash(sourceText)
    const source = sourceIdentity({
      workspaceID,
      selectionID,
      revision,
      path: reference.path,
      hash,
    })
    const expectedFactID = fileFactID(hash, reference.path)
    if (
      hash !== reference.contentHash ||
      source.id !== reference.sourceID ||
      expectedFactID !== reference.factID ||
      !rangeFits(sourceText, reference.range)
    ) {
      expansions.push(unavailable(hitID, "stale"))
      continue
    }

    const saved = store.index(expectedFactID)
    const metadata =
      saved?.content_hash === hash && saved.producer_version === SYMBOL_PRODUCER_VERSION
        ? saved
        : undefined
    let parseState = metadata?.state ?? reference.parseState
    if (reference.symbolID && !metadata) {
      const parsed = await parseSymbolSource(
        reference.path,
        sourceText,
        expectedFactID,
        principal.signal ?? new AbortController().signal,
      )
      parseState = parsed.state
      if (parsed.state !== "unavailable") {
        store.writeIndex({
          factID: expectedFactID,
          contentHash: hash,
          producerVersion: SYMBOL_PRODUCER_VERSION,
          state: parsed.state,
          facts: parsed.facts,
        })
      }
    }

    let symbol: InternalSymbolFact["symbol"] | null = null
    if (reference.symbolID) {
      const fact = store.fact(expectedFactID, reference.symbolID)
      if (
        !fact ||
        JSON.stringify(fact.symbol.range) !== JSON.stringify(reference.range) ||
        parseState !== "parsed"
      ) {
        expansions.push({
          hitID,
          status:
            parseState === "syntax-error" || parseState === "no-grammar"
              ? "unsupported"
              : "unavailable",
          source,
          symbol: null,
          range: null,
          parseState,
          code: null,
          truncated: false,
        })
        continue
      }
      symbol = fact.symbol
    }

    const rendered = renderCode(
      sourceText,
      reference.range,
      reference.range.startLine,
      EXPANSION_CONTEXT_CHARS,
    )
    const unsupported = parseState === "syntax-error" || parseState === "no-grammar"
    expansions.push({
      hitID,
      status: parseState === "unavailable" ? "unavailable" : unsupported ? "unsupported" : "ready",
      source,
      symbol: publicSymbol(symbol),
      range: reference.range,
      parseState,
      code: parseState === "unavailable" ? null : rendered.code,
      truncated: rendered.truncated,
    })
  }
  return SourceExpandOutputSchema.parse({ expansions })
}
