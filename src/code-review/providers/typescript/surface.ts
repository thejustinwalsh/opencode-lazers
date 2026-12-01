import { createHash } from "node:crypto"
import { grammarForPath, SYMBOL_GRAMMARS, SYMBOL_PARSER_VERSION } from "../../symbols/manifest.ts"
import { runSymbolWorker } from "../../symbols/worker-client.ts"
import type {
  ParsedTypeScriptEntry,
  ParsedTypeScriptSource,
  TypeScriptSurfaceFact,
  TypeScriptSurfaceGap,
  TypeScriptSurfaceInput,
  TypeScriptSurfacePin,
  TypeScriptSurfaceResult,
  TypeScriptSurfaceSide,
  TypeScriptSurfaceSideInput,
} from "./types.ts"
import { TYPESCRIPT_SURFACE_TOOL } from "./types.ts"
import type { TypeScriptSurfaceSideCoverage } from "./types.ts"
import {
  entryKey,
  packageEntryPin,
  readTypeScriptPackageSide,
  type TypeScriptPackageSide,
  typeScriptPackageEntries,
} from "./package-entries.ts"

interface PublicDeclaration {
  name: string
  kind: string
  fact: ParsedTypeScriptSource["facts"][number]
  shapeHash?: string
}

const SOURCE_BYTE_LIMIT = 2 * 1024 * 1024
const textEncoder = new TextEncoder()

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

async function parseSource(
  path: string,
  source: string,
  indexID: string,
  signal: AbortSignal,
): Promise<ParsedTypeScriptSource> {
  signal.throwIfAborted()
  const grammar = grammarForPath(path)
  if (!grammar) return { state: "no-grammar", facts: [] }
  if (textEncoder.encode(source).byteLength > SOURCE_BYTE_LIMIT)
    return { state: "unavailable", facts: [] }
  try {
    const result = await runSymbolWorker({ source, grammar, indexID }, signal)
    return { state: result.state, facts: result.facts }
  } catch {
    signal.throwIfAborted()
    return { state: "unavailable", facts: [] }
  }
}

function isExported(
  lines: readonly string[],
  symbol: PublicDeclaration["fact"]["symbol"],
): boolean {
  return (
    symbol.signature?.trimStart().startsWith("export ") === true ||
    /^\s*export\b/.test(lines[symbol.range.startLine - 1] ?? "")
  )
}

function shapeFor(fact: PublicDeclaration["fact"]): string | undefined {
  if (fact.symbol.kind === "function" || fact.symbol.kind === "class")
    return fact.signatureHash ?? undefined
  if (fact.symbol.kind === "type") return fact.shapeHash
  return undefined
}

function publicDeclaration(
  fact: PublicDeclaration["fact"],
  lines: readonly string[],
): PublicDeclaration | undefined {
  const symbol = fact.symbol
  if (!isExported(lines, symbol)) return undefined
  if (symbol.kind === "export" && symbol.name.startsWith("* from ")) return undefined
  if (symbol.parent !== null) return undefined
  const name = symbol.signature?.trimStart().startsWith("export default ") ? "default" : symbol.name
  const shapeHash = shapeFor(fact)
  return {
    name,
    kind: symbol.kind,
    fact,
    ...(shapeHash ? { shapeHash } : {}),
  }
}

function mergeDeclaration(
  declarations: Map<string, PublicDeclaration>,
  declaration: PublicDeclaration,
): void {
  const found = declarations.get(declaration.name)
  if (!found) {
    declarations.set(declaration.name, declaration)
    return
  }
  if (!declaration.shapeHash) return
  found.shapeHash = found.shapeHash
    ? [found.shapeHash, declaration.shapeHash].sort().join("\0")
    : declaration.shapeHash
}

function declarationsOf(
  source: string,
  facts: ParsedTypeScriptSource["facts"],
): Map<string, PublicDeclaration> {
  const declarations = new Map<string, PublicDeclaration>()
  const lines = source.split(/\r?\n/)
  for (const fact of facts) {
    const declaration = publicDeclaration(fact, lines)
    if (declaration) mergeDeclaration(declarations, declaration)
  }
  return declarations
}

function declarationPin(
  input: TypeScriptSurfaceInput,
  side: TypeScriptSurfaceSide,
  entry: ParsedTypeScriptEntry,
  declaration: PublicDeclaration,
): TypeScriptSurfacePin {
  return {
    comparisonID: input.comparison.comparisonID,
    side,
    revision: input[side].revision,
    path: entry.targetPath ?? entry.manifestPath,
    ...(entry.targetPath ? { range: declaration.fact.symbol.range } : {}),
  }
}

function entryFact(
  entry: ParsedTypeScriptEntry,
  change: "entry-added" | "entry-removed",
): TypeScriptSurfaceFact {
  return {
    change,
    rule: "package-entry",
    provenance: "package-manifest",
    packageName: entry.packageName,
    entry: entry.subpath,
    pin: packageEntryPin(entry),
    related: [],
  }
}

function exportFact(
  input: TypeScriptSurfaceInput,
  entry: ParsedTypeScriptEntry,
  side: TypeScriptSurfaceSide,
  change: "export-added" | "export-removed",
  declaration: PublicDeclaration,
): TypeScriptSurfaceFact {
  return {
    change,
    rule: "tree-sitter-export-name",
    provenance: "tree-sitter",
    packageName: entry.packageName,
    entry: entry.subpath,
    name: declaration.name,
    declarationKind: declaration.kind,
    pin: declarationPin(input, side, entry, declaration),
    related: [packageEntryPin(entry)],
  }
}

function shapeFact(
  input: TypeScriptSurfaceInput,
  beforeEntry: ParsedTypeScriptEntry,
  afterEntry: ParsedTypeScriptEntry,
  before: PublicDeclaration,
  after: PublicDeclaration,
): TypeScriptSurfaceFact {
  return {
    change: "declaration-shape-changed",
    rule: "tree-sitter-declaration-shape",
    provenance: "tree-sitter",
    packageName: afterEntry.packageName,
    entry: afterEntry.subpath,
    name: after.name,
    declarationKind: after.kind,
    syntaxShape: {
      base: before.shapeHash ?? "",
      head: after.shapeHash ?? "",
    },
    pin: declarationPin(input, "head", afterEntry, after),
    related: [
      declarationPin(input, "base", beforeEntry, before),
      packageEntryPin(beforeEntry),
      packageEntryPin(afterEntry),
    ],
  }
}

async function parseEntry(
  input: TypeScriptSurfaceInput,
  side: TypeScriptSurfaceSide,
  sideInput: TypeScriptSurfaceSideInput,
  entry: ParsedTypeScriptEntry,
  signal: AbortSignal,
): Promise<
  | {
      facts: ParsedTypeScriptSource["facts"]
      declarations: Map<string, PublicDeclaration>
    }
  | undefined
> {
  const path = entry.targetPath
  if (!path) return undefined
  const file = sideInput.files.find((candidate) => candidate.path === path)
  if (!file) return undefined
  const id = digest(`${input.comparison.comparisonID}\0${side}\0${path}\0${file.text}`)
  const parsed = await parseSource(path, file.text, id, signal)
  if (parsed.state !== "parsed") return undefined
  return {
    facts: parsed.facts,
    declarations: declarationsOf(file.text, parsed.facts),
  }
}

function addStarExportGaps(
  side: TypeScriptSurfaceSide,
  entry: ParsedTypeScriptEntry,
  facts: ParsedTypeScriptSource["facts"],
  gaps: TypeScriptSurfaceGap[],
): void {
  for (const fact of facts) {
    if (fact.symbol.kind === "export" && fact.symbol.name.startsWith("* from "))
      gaps.push({
        code: "star-reexport-unresolved",
        side,
        path: entry.targetPath,
        entry: entry.subpath,
      })
  }
}

function entryMap(side: TypeScriptPackageSide): Map<string, ParsedTypeScriptEntry> {
  return new Map(typeScriptPackageEntries(side).map((entry) => [entryKey(entry), entry]))
}

interface ParsedEntryPair {
  old: Awaited<ReturnType<typeof parseEntry>>
  current: Awaited<ReturnType<typeof parseEntry>>
}

function entriesComparable(
  before: ParsedTypeScriptEntry | undefined,
  after: ParsedTypeScriptEntry | undefined,
): boolean {
  if (!before && !after) return false
  if (before && !before.targetPath) return false
  if (after && !after.targetPath) return false
  return !(before && after && before.packageName !== after.packageName)
}

async function parseEntryPair(
  input: TypeScriptSurfaceInput,
  before: ParsedTypeScriptEntry | undefined,
  after: ParsedTypeScriptEntry | undefined,
  gaps: TypeScriptSurfaceGap[],
  signal: AbortSignal,
): Promise<ParsedEntryPair | undefined> {
  const old = before ? await parseEntry(input, "base", input.base, before, signal) : undefined
  const current = after ? await parseEntry(input, "head", input.head, after, signal) : undefined
  if (entryParsingSucceeded(before, after, old, current)) return { old, current }
  recordSyntaxFailure(before, after, old, gaps)
  return undefined
}

function entryParsingSucceeded(
  before: ParsedTypeScriptEntry | undefined,
  after: ParsedTypeScriptEntry | undefined,
  old: ParsedEntryPair["old"],
  current: ParsedEntryPair["current"],
): boolean {
  return (!before || old !== undefined) && (!after || current !== undefined)
}

function recordSyntaxFailure(
  before: ParsedTypeScriptEntry | undefined,
  after: ParsedTypeScriptEntry | undefined,
  old: ParsedEntryPair["old"],
  gaps: TypeScriptSurfaceGap[],
): void {
  const failedBase = !old
  const failed = failedBase ? before : after
  gaps.push({
    code: "syntax-unavailable",
    side: failedBase ? "base" : "head",
    path: failed?.targetPath,
    entry: failed?.subpath,
  })
}

function addEntryAnalysisGaps(
  before: ParsedTypeScriptEntry | undefined,
  after: ParsedTypeScriptEntry | undefined,
  parsed: ParsedEntryPair,
  gaps: TypeScriptSurfaceGap[],
): void {
  if (before && parsed.old) addStarExportGaps("base", before, parsed.old.facts, gaps)
  if (after && parsed.current) addStarExportGaps("head", after, parsed.current.facts, gaps)
  for (const [side, entry, source] of [
    ["base", before, parsed.old],
    ["head", after, parsed.current],
  ] as const) {
    if (!entry || !source) continue
    if ([...source.declarations.values()].some((declaration) => declaration.kind === "export"))
      gaps.push({
        code: "signature-not-represented",
        side,
        path: entry.targetPath,
        entry: entry.subpath,
      })
  }
}

function addEntryExports(
  input: TypeScriptSurfaceInput,
  entry: ParsedTypeScriptEntry,
  side: TypeScriptSurfaceSide,
  parsed: NonNullable<ParsedEntryPair["old"]>,
  change: "export-added" | "export-removed",
  facts: TypeScriptSurfaceFact[],
): void {
  for (const declaration of parsed.declarations.values())
    facts.push(exportFact(input, entry, side, change, declaration))
}

function compareEntryTransition(
  input: TypeScriptSurfaceInput,
  before: ParsedTypeScriptEntry | undefined,
  after: ParsedTypeScriptEntry | undefined,
  parsed: ParsedEntryPair,
  facts: TypeScriptSurfaceFact[],
): boolean | undefined {
  if (addEntryTransition(input, before, after, parsed, facts)) return true
  if (removeEntryTransition(input, before, after, parsed, facts)) return true
  if (before && after && parsed.old && parsed.current) return undefined
  return false
}

function addEntryTransition(
  input: TypeScriptSurfaceInput,
  before: ParsedTypeScriptEntry | undefined,
  after: ParsedTypeScriptEntry | undefined,
  parsed: ParsedEntryPair,
  facts: TypeScriptSurfaceFact[],
): boolean {
  if (before || !after || !parsed.current) return false
  facts.push(entryFact(after, "entry-added"))
  addEntryExports(input, after, "head", parsed.current, "export-added", facts)
  return true
}

function removeEntryTransition(
  input: TypeScriptSurfaceInput,
  before: ParsedTypeScriptEntry | undefined,
  after: ParsedTypeScriptEntry | undefined,
  parsed: ParsedEntryPair,
  facts: TypeScriptSurfaceFact[],
): boolean {
  if (!before || after || !parsed.old) return false
  facts.push(entryFact(before, "entry-removed"))
  addEntryExports(input, before, "base", parsed.old, "export-removed", facts)
  return true
}

function compareExistingDeclaration(
  input: TypeScriptSurfaceInput,
  before: ParsedTypeScriptEntry,
  after: ParsedTypeScriptEntry,
  declaration: PublicDeclaration,
  next: PublicDeclaration | undefined,
  facts: TypeScriptSurfaceFact[],
  gaps: TypeScriptSurfaceGap[],
): void {
  if (!next) {
    facts.push(exportFact(input, before, "base", "export-removed", declaration))
    return
  }
  if (declaration.kind !== next.kind) {
    facts.push(exportFact(input, before, "base", "export-removed", declaration))
    facts.push(exportFact(input, after, "head", "export-added", next))
    return
  }
  if (declaration.shapeHash && next.shapeHash) {
    if (declaration.shapeHash !== next.shapeHash)
      facts.push(shapeFact(input, before, after, declaration, next))
    return
  }
  if (!declaration.shapeHash && declaration.fact.symbol.textHash !== next.fact.symbol.textHash)
    gaps.push({
      code: "signature-not-represented",
      side: "head",
      path: after.targetPath,
      entry: after.subpath,
    })
}

function compareExistingDeclarations(
  input: TypeScriptSurfaceInput,
  before: ParsedTypeScriptEntry,
  after: ParsedTypeScriptEntry,
  old: NonNullable<ParsedEntryPair["old"]>,
  current: NonNullable<ParsedEntryPair["current"]>,
  facts: TypeScriptSurfaceFact[],
  gaps: TypeScriptSurfaceGap[],
): void {
  for (const [name, declaration] of old.declarations)
    compareExistingDeclaration(
      input,
      before,
      after,
      declaration,
      current.declarations.get(name),
      facts,
      gaps,
    )
  for (const [name, declaration] of current.declarations) {
    if (!old.declarations.has(name))
      facts.push(exportFact(input, after, "head", "export-added", declaration))
  }
}

async function compareEntry(
  input: TypeScriptSurfaceInput,
  before: ParsedTypeScriptEntry | undefined,
  after: ParsedTypeScriptEntry | undefined,
  facts: TypeScriptSurfaceFact[],
  gaps: TypeScriptSurfaceGap[],
  signal: AbortSignal,
): Promise<boolean> {
  if (!entriesComparable(before, after)) return false
  const parsed = await parseEntryPair(input, before, after, gaps, signal)
  if (!parsed) return false
  addEntryAnalysisGaps(before, after, parsed, gaps)
  const transition = compareEntryTransition(input, before, after, parsed, facts)
  if (transition !== undefined) return transition
  compareExistingDeclarations(input, before!, after!, parsed.old!, parsed.current!, facts, gaps)
  return true
}

function emptyCoverage(side: TypeScriptSurfaceSideCoverage): TypeScriptSurfaceSideCoverage {
  return { ...side, parsedEntries: 0 }
}

interface EntryComparison {
  facts: TypeScriptSurfaceFact[]
  gaps: TypeScriptSurfaceGap[]
  baseParsed: number
  headParsed: number
}

async function compareEntries(
  input: TypeScriptSurfaceInput,
  basePackages: TypeScriptPackageSide,
  headPackages: TypeScriptPackageSide,
  signal: AbortSignal,
): Promise<EntryComparison> {
  const before = entryMap(basePackages)
  const after = entryMap(headPackages)
  const keys = new Set([...before.keys(), ...after.keys()])
  const result: EntryComparison = { facts: [], gaps: [], baseParsed: 0, headParsed: 0 }
  for (const key of [...keys].sort()) {
    signal.throwIfAborted()
    const didAnalyze = await compareEntry(
      input,
      before.get(key),
      after.get(key),
      result.facts,
      result.gaps,
      signal,
    )
    if (!didAnalyze) continue
    if (before.has(key)) result.baseParsed += 1
    if (after.has(key)) result.headParsed += 1
  }
  return result
}

export async function compareTypeScriptSurface(
  input: TypeScriptSurfaceInput,
  initialCoverage: {
    base: TypeScriptSurfaceSideCoverage
    head: TypeScriptSurfaceSideCoverage
  },
  initialGaps: readonly TypeScriptSurfaceGap[],
  signal: AbortSignal,
): Promise<TypeScriptSurfaceResult> {
  const basePackages = readTypeScriptPackageSide(input, "base")
  const headPackages = readTypeScriptPackageSide(input, "head")
  const gaps = [...initialGaps, ...basePackages.gaps, ...headPackages.gaps]
  let comparison: EntryComparison = { facts: [], gaps: [], baseParsed: 0, headParsed: 0 }
  if (input.base.complete && input.head.complete) {
    comparison = await compareEntries(input, basePackages, headPackages, signal)
  }
  gaps.push(...comparison.gaps)
  const base = emptyCoverage({ ...initialCoverage.base, parsedEntries: comparison.baseParsed })
  const head = emptyCoverage({ ...initialCoverage.head, parsedEntries: comparison.headParsed })
  return {
    comparisonID: input.comparison.comparisonID,
    tool: TYPESCRIPT_SURFACE_TOOL,
    status:
      gaps.length > 0
        ? comparison.baseParsed + comparison.headParsed > 0
          ? "partial"
          : "unavailable"
        : "complete",
    coverage: {
      parser: SYMBOL_PARSER_VERSION,
      grammars: [
        `typescript:${SYMBOL_GRAMMARS.typescript.version}`,
        `tsx:${SYMBOL_GRAMMARS.tsx.version}`,
        `javascript:${SYMBOL_GRAMMARS.javascript.version}`,
      ],
      base,
      head,
      gaps,
    },
    exports: comparison.facts,
  }
}
