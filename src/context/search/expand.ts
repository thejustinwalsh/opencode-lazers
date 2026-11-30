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
  type HitReference,
  type ParseState,
  type Permission,
  type Principal,
} from "./model.ts"
import { ContextSourceSearchStore } from "./store.ts"

type ExpansionInput = {
  root: string
  repository: TaskRepository
  store: ContextSourceSearchStore
  allow: Permission
  principal: Principal
  workspaceID: string
  args: SourceExpandInput
}

type ExpansionState = Pick<ExpansionInput, "root" | "store" | "allow" | "principal"> & {
  workspaceID: string
  selectionID: string
  revision: string | null
  currentPaths: Set<string>
}

type CurrentSource = {
  text: string
  source: ReturnType<typeof sourceIdentity>
  factID: string
}

type SourceReadResult = { source: CurrentSource } | { status: "stale" | "denied" }
type SymbolResult =
  | {
      status: "ready"
      symbol: InternalSymbolFact["symbol"] | null
      parseState: Exclude<ParseState, "unavailable">
    }
  | { status: "unsupported"; parseState: "syntax-error" | "no-grammar" }
  | { status: "unavailable"; parseState: ParseState }
type ExpansionResult = SourceExpandOutput["expansions"][number]

function unavailable(hitID: string, status: "stale" | "denied" | "unavailable"): ExpansionResult {
  return {
    hitID,
    status,
    source: null,
    symbol: null,
    range: null,
    parseState: null,
    code: null,
    truncated: false,
  }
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

async function expansionState(input: ExpansionInput): Promise<ExpansionState> {
  const [sourceSelection, revision] = await Promise.all([
    currentSourceFiles(input.repository, input.root, input.repository.projectDirectory),
    currentRevision(input.root),
  ])
  return {
    root: input.root,
    store: input.store,
    allow: input.allow,
    principal: input.principal,
    workspaceID: input.workspaceID,
    selectionID: fingerprint({
      definition: sourceSelection.definition,
      profileRevision: sourceSelection.profileRevision,
    }),
    revision,
    currentPaths: new Set(sourceSelection.files.filter(validSourcePath)),
  }
}

function referenceIsCurrent(reference: HitReference, state: ExpansionState): boolean {
  return (
    reference.workspaceID === state.workspaceID &&
    reference.selectionID === state.selectionID &&
    reference.revision === state.revision &&
    reference.producerVersion === SYMBOL_PRODUCER_VERSION &&
    state.currentPaths.has(reference.path)
  )
}

async function currentSource(
  reference: HitReference,
  state: ExpansionState,
): Promise<SourceReadResult> {
  if (!referenceIsCurrent(reference, state)) return { status: "stale" }
  if (!(await state.allow(reference.path, state.principal, state.root))) return { status: "denied" }

  let text: string
  try {
    text = await readSource(state.root, reference.path)
  } catch {
    state.principal.signal?.throwIfAborted()
    return { status: "stale" }
  }

  const hash = contentHash(text)
  const source = sourceIdentity({
    workspaceID: state.workspaceID,
    selectionID: state.selectionID,
    revision: state.revision,
    path: reference.path,
    hash,
  })
  const factID = fileFactID(hash, reference.path)
  if (
    hash !== reference.contentHash ||
    source.id !== reference.sourceID ||
    factID !== reference.factID ||
    !rangeFits(text, reference.range)
  )
    return { status: "stale" }
  return { source: { text, source, factID } }
}

function storedParseState(
  reference: HitReference,
  source: CurrentSource,
  store: ContextSourceSearchStore,
): ParseState | undefined {
  const metadata = store.index(source.factID)
  return metadata?.content_hash === reference.contentHash &&
    metadata.producer_version === SYMBOL_PRODUCER_VERSION
    ? metadata.state
    : undefined
}

async function parseCurrentSource(
  reference: HitReference,
  source: CurrentSource,
  state: ExpansionState,
): Promise<ParseState> {
  const parsed = await parseSymbolSource(
    reference.path,
    source.text,
    source.factID,
    state.principal.signal ?? new AbortController().signal,
  )
  if (parsed.state !== "unavailable") {
    state.store.writeIndex({
      factID: source.factID,
      contentHash: reference.contentHash,
      producerVersion: SYMBOL_PRODUCER_VERSION,
      state: parsed.state,
      facts: parsed.facts,
    })
  }
  return parsed.state
}

async function currentParseState(
  reference: HitReference,
  source: CurrentSource,
  state: ExpansionState,
): Promise<ParseState> {
  const saved = storedParseState(reference, source, state.store)
  if (!reference.symbolID) return saved ?? reference.parseState
  if (saved) return saved
  return await parseCurrentSource(reference, source, state)
}

function symbolForReference(
  reference: HitReference,
  source: CurrentSource,
  parseState: ParseState,
  store: ContextSourceSearchStore,
): SymbolResult {
  if (parseState === "unavailable") return { status: "unavailable", parseState }
  if (reference.symbolID && (parseState === "syntax-error" || parseState === "no-grammar"))
    return { status: "unsupported", parseState }
  if (!reference.symbolID) return { status: "ready", symbol: null, parseState }

  const fact = store.fact(source.factID, reference.symbolID)
  if (
    !fact ||
    JSON.stringify(fact.symbol.range) !== JSON.stringify(reference.range) ||
    parseState !== "parsed"
  )
    return { status: "unavailable", parseState }
  return { status: "ready", symbol: fact.symbol, parseState }
}

function resolvedSymbolFailure(
  hitID: string,
  source: CurrentSource,
  result: Extract<SymbolResult, { status: "unsupported" | "unavailable" }>,
): ExpansionResult {
  return {
    hitID,
    status: result.status,
    source: source.source,
    symbol: null,
    range: null,
    parseState: result.parseState,
    code: null,
    truncated: false,
  }
}

function renderedExpansion(
  hitID: string,
  reference: HitReference,
  source: CurrentSource,
  result: Extract<SymbolResult, { status: "ready" }>,
): ExpansionResult {
  const rendered = renderCode(
    source.text,
    reference.range,
    reference.range.startLine,
    EXPANSION_CONTEXT_CHARS,
  )
  const unsupported = result.parseState === "syntax-error" || result.parseState === "no-grammar"
  return {
    hitID,
    status: unsupported ? "unsupported" : "ready",
    source: source.source,
    symbol: publicSymbol(result.symbol),
    range: reference.range,
    parseState: result.parseState,
    code: rendered.code,
    truncated: rendered.truncated,
  }
}

async function expandOne(hitID: string, state: ExpansionState): Promise<ExpansionResult> {
  const reference = decodeHit(hitID)
  if (!reference) return unavailable(hitID, "unavailable")
  const current = await currentSource(reference, state)
  if ("status" in current) return unavailable(hitID, current.status)
  const parseState = await currentParseState(reference, current.source, state)
  const symbol = symbolForReference(reference, current.source, parseState, state.store)
  if (symbol.status !== "ready") return resolvedSymbolFailure(hitID, current.source, symbol)
  return renderedExpansion(hitID, reference, current.source, symbol)
}

export async function expandSourceHits(input: ExpansionInput): Promise<SourceExpandOutput> {
  input.principal.signal?.throwIfAborted()
  const state = await expansionState(input)
  const expansions: ExpansionResult[] = []
  for (const hitID of input.args.hitIDs) {
    input.principal.signal?.throwIfAborted()
    expansions.push(await expandOne(hitID, state))
  }
  return SourceExpandOutputSchema.parse({ expansions })
}
