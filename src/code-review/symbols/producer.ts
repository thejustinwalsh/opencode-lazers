import { Buffer } from "node:buffer"
import { z } from "zod"
import { fingerprint } from "../../identity.ts"
import {
  CodeReviewSectionPageSchema,
  CodeReviewSymbolPageSchema,
  type CodeReviewSectionPage,
  type CodeReviewSectionsInput,
  type CodeReviewSide,
  type CodeReviewSourceIdentity,
  type CodeReviewSymbolsInput,
  type CodeReviewSymbolPage,
} from "../contract.ts"
import { CodeReviewSourceIdentitySchema } from "../source-contract.ts"
import type { CodeReviewResolver } from "../comparisons/resolver.ts"
import { readStructuralComparison } from "../analysis/structural.ts"
import { StructuralDiffSchema } from "../structural/contract.ts"
import { readCrossFileInputs, type CrossFileBuild } from "./cross-file-inputs.ts"
import { MAX_SYMBOL_SOURCE_BYTES } from "./limits.ts"
import { deriveChangedSections } from "./sections.ts"
import { SYMBOL_CLASSIFIER_VERSION, SYMBOL_PRODUCER_VERSION } from "./manifest.ts"
import { grammarForPath } from "./manifest.ts"
import { CodeReviewSymbolStore } from "./store.ts"
import type { InternalSymbolFact } from "./worker-protocol.ts"
import { runSymbolWorker } from "./worker-client.ts"
import type { CodeReviewSection } from "./contract.ts"

const DEFAULT_PAGE_SIZE = 50
const CursorSchema = z.object({
  version: z.literal(1),
  identity: z.string().min(1),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
})

type ParseState = "parsed" | "syntax-error" | "no-grammar" | "unavailable"
type ParsedSource = {
  indexID: string | null
  state: ParseState
  facts: InternalSymbolFact[]
}
type StructuralResult = Awaited<ReturnType<typeof readStructuralComparison>>
type SectionBuild = {
  state: CodeReviewSectionPage["state"]
  baseIndexID: string | null
  headIndexID: string | null
  relatedIndexIDs: string[]
  sections: CodeReviewSection[]
}
type SectionTexts = { baseText: string | null; headText: string | null }

function emptySectionBuild(state: SectionBuild["state"]): SectionBuild {
  return { state, baseIndexID: null, headIndexID: null, relatedIndexIDs: [], sections: [] }
}

function emptyParsedSource(): ParsedSource {
  return { indexID: null, state: "parsed", facts: [] }
}

function sectionState(base: ParsedSource, head: ParsedSource): SectionBuild["state"] {
  if (base.state === "unavailable" || head.state === "unavailable") return "unavailable"
  return base.state === "parsed" && head.state === "parsed" ? "ready" : "fallback"
}

export function symbolIndexID(source: CodeReviewSourceIdentity): string {
  return fingerprint({ source, producerVersion: SYMBOL_PRODUCER_VERSION })
}

export async function parseSymbolSource(
  path: string,
  source: string,
  indexID: string,
  signal: AbortSignal,
): Promise<{ state: ParseState; facts: InternalSymbolFact[] }> {
  signal.throwIfAborted()
  const grammar = grammarForPath(path)
  if (!grammar) return { state: "no-grammar", facts: [] }
  if (Buffer.byteLength(source, "utf8") > MAX_SYMBOL_SOURCE_BYTES)
    return { state: "unavailable", facts: [] }
  try {
    const result = await runSymbolWorker({ source, grammar, indexID }, signal)
    return { state: result.state, facts: result.facts }
  } catch {
    signal.throwIfAborted()
    return { state: "unavailable", facts: [] }
  }
}

type CursorIdentity = "symbol" | "section"

function encodeCursor(identity: string, offset: number): string {
  return Buffer.from(JSON.stringify({ version: 1, identity, offset })).toString("base64url")
}

function decodeCursor(cursor: string | undefined, identity: string, kind: CursorIdentity): number {
  if (cursor === undefined) return 0
  if (!/^[A-Za-z0-9_-]{1,2048}$/.test(cursor)) throw new Error(`Invalid ${kind} cursor`)
  const value = parseCursor(cursor, kind)
  if (value.identity !== identity)
    throw new Error(`${kind} cursor does not belong to this pinned result`)
  return value.offset
}

function parseCursor(cursor: string, kind: CursorIdentity): z.infer<typeof CursorSchema> {
  try {
    return CursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")))
  } catch {
    throw new Error(`${kind} cursor does not belong to this pinned result`)
  }
}

function checkRange(source: CodeReviewSourceIdentity): CodeReviewSourceIdentity {
  return CodeReviewSourceIdentitySchema.parse(source)
}

export class CodeReviewSymbolProducer {
  readonly store: CodeReviewSymbolStore

  constructor(readonly resolver: CodeReviewResolver) {
    this.store = new CodeReviewSymbolStore(resolver.repository)
  }

  async symbols(
    input: Pick<CodeReviewSymbolsInput, "source" | "limit" | "cursor">,
    signal: AbortSignal,
  ): Promise<CodeReviewSymbolPage> {
    signal.throwIfAborted()
    const source = checkRange(input.source)
    if (source.projectID !== this.resolver.projectID)
      throw new Error("Pinned source belongs to another project")
    this.resolver.validatePinnedSource(source, signal)
    const indexID = symbolIndexID(source)
    const limit = input.limit ?? DEFAULT_PAGE_SIZE
    const offset = decodeCursor(input.cursor, indexID, "symbol")
    const indexed = await this.indexSource(source, signal)
    signal.throwIfAborted()
    if (indexed.state === "unavailable")
      return CodeReviewSymbolPageSchema.parse({
        source,
        producerVersion: SYMBOL_PRODUCER_VERSION,
        indexID,
        state: "unavailable",
        symbols: [],
        nextCursor: null,
      })

    const saved = this.store.indexMetadata(indexID)
    if (!saved || saved.source_json !== JSON.stringify(source))
      throw new Error("Pinned symbol index is unavailable")
    if (offset > saved.symbol_count) throw new Error("Symbol cursor is outside the pinned index")
    const symbols = this.store.pageSymbols(indexID, offset, limit)
    return CodeReviewSymbolPageSchema.parse({
      source,
      producerVersion: SYMBOL_PRODUCER_VERSION,
      indexID,
      state: saved.state,
      symbols,
      nextCursor:
        offset + symbols.length < saved.symbol_count
          ? encodeCursor(indexID, offset + symbols.length)
          : null,
    })
  }

  async sections(
    input: Pick<
      CodeReviewSectionsInput,
      "comparisonID" | "path" | "previousPath" | "baseSide" | "headSide" | "limit" | "cursor"
    >,
    signal: AbortSignal,
  ): Promise<CodeReviewSectionPage> {
    signal.throwIfAborted()
    const structuralInput = {
      comparisonID: input.comparisonID,
      path: input.path,
      ...(input.previousPath === undefined ? {} : { previousPath: input.previousPath }),
      ...(input.baseSide === undefined ? {} : { baseSide: input.baseSide }),
      ...(input.headSide === undefined ? {} : { headSide: input.headSide }),
    }
    const structural = await readStructuralComparison(this.resolver, structuralInput, signal)
    const comparisonID = structural.comparison.comparisonID
    const limit = input.limit ?? DEFAULT_PAGE_SIZE
    const built = await this.buildSections(
      structural,
      input.previousPath ?? input.path,
      input.path,
      input.baseSide ?? "base",
      input.headSide ?? "head",
      signal,
    )
    signal.throwIfAborted()
    const sectionsID = this.sectionsID(
      structural,
      built.baseIndexID,
      built.headIndexID,
      built.state,
      built.relatedIndexIDs,
    )
    this.writeSectionIndex(structural, comparisonID, sectionsID, built)
    const offset = decodeCursor(input.cursor, sectionsID, "section")
    return this.sectionPage(structural, comparisonID, sectionsID, offset, limit)
  }

  private async buildSections(
    structural: StructuralResult,
    selectedBasePath: string,
    selectedHeadPath: string,
    selectedBaseSide: CodeReviewSide,
    selectedHeadSide: CodeReviewSide,
    signal: AbortSignal,
  ): Promise<SectionBuild> {
    if (structural.status === "unavailable") return emptySectionBuild("unavailable")
    if (!structural.diff || structural.diff.engine !== "difftastic")
      return emptySectionBuild("fallback")
    const texts = await this.readSectionTexts(structural, signal)
    if (!texts) return emptySectionBuild("unavailable")
    return this.buildIndexedSections(
      structural,
      texts,
      selectedBasePath,
      selectedHeadPath,
      selectedBaseSide,
      selectedHeadSide,
      signal,
    )
  }

  private async buildIndexedSections(
    structural: StructuralResult,
    texts: SectionTexts,
    selectedBasePath: string,
    selectedHeadPath: string,
    selectedBaseSide: CodeReviewSide,
    selectedHeadSide: CodeReviewSide,
    signal: AbortSignal,
  ): Promise<SectionBuild> {
    const [base, head] = await this.indexSectionSides(structural, texts, signal)
    const state = sectionState(base, head)
    if (state !== "ready")
      return {
        state,
        baseIndexID: base.indexID,
        headIndexID: head.indexID,
        relatedIndexIDs: [],
        sections: [],
      }

    const related = await readCrossFileInputs({
      resolver: this.resolver,
      comparisonID: structural.comparison.comparisonID,
      selectedBasePath,
      selectedHeadPath,
      selectedBaseSide,
      selectedHeadSide,
      signal,
      indexSource: (source, sourceSignal) =>
        this.indexSource(source, sourceSignal, undefined, true),
    })
    if (related.state !== "ready")
      return {
        state: related.state,
        baseIndexID: base.indexID,
        headIndexID: head.indexID,
        relatedIndexIDs: related.indexIDs,
        sections: [],
      }
    return this.classifiedSections(structural, texts, base, head, related)
  }

  private classifiedSections(
    structural: StructuralResult,
    texts: SectionTexts,
    base: ParsedSource,
    head: ParsedSource,
    related: CrossFileBuild,
  ): SectionBuild {
    const state = "ready" as const
    const sectionsID = this.sectionsID(
      structural,
      base.indexID,
      head.indexID,
      state,
      related.indexIDs,
    )
    const sections = deriveChangedSections({
      sectionsID,
      producerVersion: SYMBOL_PRODUCER_VERSION,
      diff: StructuralDiffSchema.parse(structural.diff),
      base: {
        path: structural.baseSource?.path ?? null,
        text: texts.baseText,
        facts: base.facts,
      },
      head: {
        path: structural.headSource?.path ?? null,
        text: texts.headText,
        facts: head.facts,
      },
      crossFileCandidates: related.candidates,
    })
    return {
      state,
      baseIndexID: base.indexID,
      headIndexID: head.indexID,
      relatedIndexIDs: related.indexIDs,
      sections,
    }
  }

  private async readSectionTexts(
    structural: StructuralResult,
    signal: AbortSignal,
  ): Promise<SectionTexts | undefined> {
    const [base, head] = await Promise.allSettled([
      structural.baseSource
        ? this.resolver.structuralSourceText(structural.baseSource, signal)
        : Promise.resolve(null),
      structural.headSource
        ? this.resolver.structuralSourceText(structural.headSource, signal)
        : Promise.resolve(null),
    ])
    signal.throwIfAborted()
    if (base.status === "rejected" || head.status === "rejected") return undefined
    return { baseText: base.value, headText: head.value }
  }

  private async indexSectionSides(
    structural: StructuralResult,
    texts: SectionTexts,
    signal: AbortSignal,
  ): Promise<[ParsedSource, ParsedSource]> {
    return Promise.all([
      structural.baseSource
        ? this.indexSource(structural.baseSource, signal, texts.baseText, true)
        : Promise.resolve(emptyParsedSource()),
      structural.headSource
        ? this.indexSource(structural.headSource, signal, texts.headText, true)
        : Promise.resolve(emptyParsedSource()),
    ])
  }

  private writeSectionIndex(
    structural: StructuralResult,
    comparisonID: string,
    sectionsID: string,
    built: SectionBuild,
  ) {
    if (built.state === "unavailable") return
    const cached = this.store.sectionIndex(sectionsID)
    if (cached) {
      if (
        cached.comparison_id !== comparisonID ||
        cached.source_id !== structural.sourceID ||
        cached.producer_version !== SYMBOL_PRODUCER_VERSION ||
        cached.state !== built.state
      )
        throw new Error("Pinned section index belongs to another result")
      return
    }
    this.store.writeSections({
      sectionsID,
      comparisonID,
      sourceID: structural.sourceID,
      producerVersion: SYMBOL_PRODUCER_VERSION,
      state: built.state,
      sections: built.sections,
    })
  }

  private sectionPage(
    structural: StructuralResult,
    comparisonID: string,
    sectionsID: string,
    offset: number,
    limit: number,
  ): CodeReviewSectionPage {
    const saved = this.store.sectionIndex(sectionsID)
    if (!saved)
      return CodeReviewSectionPageSchema.parse({
        comparison: structural.comparison,
        sourceID: structural.sourceID,
        sectionsID,
        producerVersion: SYMBOL_PRODUCER_VERSION,
        state: "unavailable",
        sections: [],
        nextCursor: null,
      })
    if (
      saved.comparison_id !== comparisonID ||
      saved.source_id !== structural.sourceID ||
      saved.producer_version !== SYMBOL_PRODUCER_VERSION
    )
      throw new Error("Section cursor does not belong to this pinned comparison")
    if (offset > saved.section_count) throw new Error("Section cursor is outside the pinned result")
    const sections = this.store.pageSections(sectionsID, offset, limit)
    return CodeReviewSectionPageSchema.parse({
      comparison: structural.comparison,
      sourceID: structural.sourceID,
      sectionsID,
      producerVersion: SYMBOL_PRODUCER_VERSION,
      state: saved.state,
      sections,
      nextCursor:
        offset + sections.length < saved.section_count
          ? encodeCursor(sectionsID, offset + sections.length)
          : null,
    })
  }

  private async indexSource(
    source: CodeReviewSourceIdentity,
    signal: AbortSignal,
    providedText?: string | null,
    includeFacts = false,
  ): Promise<ParsedSource> {
    signal.throwIfAborted()
    const indexID = symbolIndexID(source)
    const cached = this.store.indexMetadata(indexID)
    const restored = this.restoreIndex(cached, source, indexID, includeFacts)
    if (restored) return restored
    if (!grammarForPath(source.path)) return this.storeNoGrammar(source, indexID)
    return this.indexUncachedSource(source, indexID, signal, providedText, includeFacts)
  }

  private restoreIndex(
    cached: ReturnType<CodeReviewSymbolStore["indexMetadata"]>,
    source: CodeReviewSourceIdentity,
    indexID: string,
    includeFacts: boolean,
  ): ParsedSource | undefined {
    if (!cached) return undefined
    if (
      cached.source_json !== JSON.stringify(source) ||
      cached.producer_version !== SYMBOL_PRODUCER_VERSION
    )
      throw new Error("Pinned symbol index belongs to another source")
    return {
      indexID,
      state: cached.state,
      facts: includeFacts ? this.store.indexFacts(indexID) : [],
    }
  }

  private storeNoGrammar(source: CodeReviewSourceIdentity, indexID: string): ParsedSource {
    this.store.writeIndex({
      indexID,
      source,
      producerVersion: SYMBOL_PRODUCER_VERSION,
      state: "no-grammar",
      facts: [],
    })
    return { indexID, state: "no-grammar", facts: [] }
  }

  private async indexUncachedSource(
    source: CodeReviewSourceIdentity,
    indexID: string,
    signal: AbortSignal,
    providedText: string | null | undefined,
    includeFacts: boolean,
  ): Promise<ParsedSource> {
    const loaded = await this.loadSourceText(source, signal, providedText)
    if (!loaded.ok || loaded.text === null) return { indexID, state: "unavailable", facts: [] }
    const parsed = await parseSymbolSource(source.path, loaded.text, indexID, signal)
    signal.throwIfAborted()
    if (parsed.state !== "unavailable")
      this.store.writeIndex({
        indexID,
        source,
        producerVersion: SYMBOL_PRODUCER_VERSION,
        state: parsed.state,
        facts: parsed.facts,
      })
    return {
      indexID,
      state: parsed.state,
      facts: includeFacts ? parsed.facts : [],
    }
  }

  private async loadSourceText(
    source: CodeReviewSourceIdentity,
    signal: AbortSignal,
    providedText: string | null | undefined,
  ): Promise<{ ok: true; text: string | null } | { ok: false }> {
    if (providedText !== undefined) return { ok: true, text: providedText }
    try {
      return { ok: true, text: await this.resolver.structuralSourceText(source, signal) }
    } catch {
      signal.throwIfAborted()
      return { ok: false }
    }
  }

  private sectionsID(
    structural: StructuralResult,
    baseIndexID: string | null,
    headIndexID: string | null,
    state?: CodeReviewSectionPage["state"],
    relatedIndexIDs: readonly string[] = [],
  ): string {
    return fingerprint({
      comparison: structural.comparison,
      sourceID: structural.sourceID,
      structuralDiff: structural.diff
        ? {
            engineVersion: structural.diff.engineVersion,
            engine: structural.diff.engine,
            status: structural.diff.status,
          }
        : structural.reason,
      baseIndexID,
      headIndexID,
      relatedIndexIDs,
      producerVersion: SYMBOL_PRODUCER_VERSION,
      classifierVersion: SYMBOL_CLASSIFIER_VERSION,
      state,
    })
  }
}
