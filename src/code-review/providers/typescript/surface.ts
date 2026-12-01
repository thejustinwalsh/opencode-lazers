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

function declarationName(symbol: PublicDeclaration["fact"]["symbol"]): string {
  return symbol.signature?.trimStart().startsWith("export default ") ? "default" : symbol.name
}

function combineShape(found: PublicDeclaration, shapeHash: string | undefined): void {
  if (!shapeHash) return
  found.shapeHash = found.shapeHash ? [found.shapeHash, shapeHash].sort().join("\0") : shapeHash
}

function publicDeclaration(
  fact: PublicDeclaration["fact"],
  name: string,
  shapeHash: string | undefined,
): PublicDeclaration {
  return {
    name,
    kind: fact.symbol.kind,
    fact,
    ...(shapeHash ? { shapeHash } : {}),
  }
}

function declarationsOf(
  source: string,
  facts: ParsedTypeScriptSource["facts"],
): Map<string, PublicDeclaration> {
  const declarations = new Map<string, PublicDeclaration>()
  const lines = source.split(/\r?\n/)
  for (const fact of facts) {
    const symbol = fact.symbol
    if (!isPublicFact(lines, fact)) continue
    const name = declarationName(symbol)
    const found = declarations.get(name)
    const shapeHash = shapeFor(fact)
    if (found) {
      combineShape(found, shapeHash)
      continue
    }
    declarations.set(name, publicDeclaration(fact, name, shapeHash))
  }
  return declarations
}

function isPublicFact(lines: readonly string[], fact: PublicDeclaration["fact"]): boolean {
  const symbol = fact.symbol
  return (
    isExported(lines, symbol) &&
    !(symbol.kind === "export" && symbol.name.startsWith("* from ")) &&
    symbol.parent === null
  )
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

function comparableEntryPair(
  before: ParsedTypeScriptEntry | undefined,
  after: ParsedTypeScriptEntry | undefined,
): boolean {
  return (
    (before === undefined || before.targetPath !== undefined) &&
    (after === undefined || after.targetPath !== undefined) &&
    !(before && after && before.packageName !== after.packageName)
  )
}

interface ParsedEntryPair {
  old: Awaited<ReturnType<typeof parseEntry>>
  current: Awaited<ReturnType<typeof parseEntry>>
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
  if (before && !old) {
    gaps.push({
      code: "syntax-unavailable",
      side: "base",
      path: before.targetPath,
      entry: before.subpath,
    })
    return undefined
  }
  if (after && !current) {
    gaps.push({
      code: "syntax-unavailable",
      side: "head",
      path: after.targetPath,
      entry: after.subpath,
    })
    return undefined
  }
  return { old, current }
}

function addEntryParserGaps(
  before: ParsedTypeScriptEntry | undefined,
  after: ParsedTypeScriptEntry | undefined,
  old: ParsedEntryPair["old"],
  current: ParsedEntryPair["current"],
  gaps: TypeScriptSurfaceGap[],
): void {
  if (before && old) addStarExportGaps("base", before, old.facts, gaps)
  if (after && current) addStarExportGaps("head", after, current.facts, gaps)
  for (const [side, entry, parsed] of [
    ["base", before, old],
    ["head", after, current],
  ] as const) {
    if (!entry || !parsed) continue
    if ([...parsed.declarations.values()].some((declaration) => declaration.kind === "export"))
      gaps.push({
        code: "signature-not-represented",
        side,
        path: entry.targetPath,
        entry: entry.subpath,
      })
  }
}

function addAddedOrRemovedEntryFacts(
  input: TypeScriptSurfaceInput,
  before: ParsedTypeScriptEntry | undefined,
  after: ParsedTypeScriptEntry | undefined,
  old: ParsedEntryPair["old"],
  current: ParsedEntryPair["current"],
  facts: TypeScriptSurfaceFact[],
): boolean {
  if (!before && after && current) {
    facts.push(entryFact(after, "entry-added"))
    for (const declaration of current.declarations.values())
      facts.push(exportFact(input, after, "head", "export-added", declaration))
    return true
  }
  if (before && !after && old) {
    facts.push(entryFact(before, "entry-removed"))
    for (const declaration of old.declarations.values())
      facts.push(exportFact(input, before, "base", "export-removed", declaration))
    return true
  }
  return false
}

function compareDeclarations(
  input: TypeScriptSurfaceInput,
  before: ParsedTypeScriptEntry,
  after: ParsedTypeScriptEntry,
  old: NonNullable<ParsedEntryPair["old"]>,
  current: NonNullable<ParsedEntryPair["current"]>,
  facts: TypeScriptSurfaceFact[],
  gaps: TypeScriptSurfaceGap[],
): void {
  for (const [name, declaration] of old.declarations) {
    const next = current.declarations.get(name)
    if (!next) {
      facts.push(exportFact(input, before, "base", "export-removed", declaration))
      continue
    }
    if (declaration.kind !== next.kind) {
      facts.push(exportFact(input, before, "base", "export-removed", declaration))
      facts.push(exportFact(input, after, "head", "export-added", next))
      continue
    }
    compareDeclarationShape(input, before, after, declaration, next, facts, gaps)
  }
  for (const [name, declaration] of current.declarations)
    if (!old.declarations.has(name))
      facts.push(exportFact(input, after, "head", "export-added", declaration))
}

function compareDeclarationShape(
  input: TypeScriptSurfaceInput,
  beforeEntry: ParsedTypeScriptEntry,
  afterEntry: ParsedTypeScriptEntry,
  before: PublicDeclaration,
  after: PublicDeclaration,
  facts: TypeScriptSurfaceFact[],
  gaps: TypeScriptSurfaceGap[],
): void {
  if (before.shapeHash && after.shapeHash) {
    if (before.shapeHash !== after.shapeHash)
      facts.push(shapeFact(input, beforeEntry, afterEntry, before, after))
    return
  }
  if (before.fact.symbol.textHash === after.fact.symbol.textHash) return
  gaps.push({
    code: "signature-not-represented",
    side: "head",
    path: afterEntry.targetPath,
    entry: afterEntry.subpath,
  })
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

async function compareEntry(
  input: TypeScriptSurfaceInput,
  before: ParsedTypeScriptEntry | undefined,
  after: ParsedTypeScriptEntry | undefined,
  facts: TypeScriptSurfaceFact[],
  gaps: TypeScriptSurfaceGap[],
  signal: AbortSignal,
): Promise<boolean> {
  if (!comparableEntryPair(before, after)) return false
  const parsed = await parseEntryPair(input, before, after, gaps, signal)
  if (!parsed) return false
  addEntryParserGaps(before, after, parsed.old, parsed.current, gaps)
  if (addAddedOrRemovedEntryFacts(input, before, after, parsed.old, parsed.current, facts))
    return true
  if (!before || !after || !parsed.old || !parsed.current) return false
  compareDeclarations(input, before, after, parsed.old, parsed.current, facts, gaps)
  return true
}

function emptyCoverage(side: TypeScriptSurfaceSideCoverage): TypeScriptSurfaceSideCoverage {
  return { ...side, parsedEntries: 0 }
}

async function analyzeEntries(
  input: TypeScriptSurfaceInput,
  before: Map<string, ParsedTypeScriptEntry>,
  after: Map<string, ParsedTypeScriptEntry>,
  facts: TypeScriptSurfaceFact[],
  gaps: TypeScriptSurfaceGap[],
  signal: AbortSignal,
): Promise<{ baseParsed: number; headParsed: number }> {
  let baseParsed = 0
  let headParsed = 0
  const keys = new Set([...before.keys(), ...after.keys()])
  for (const key of [...keys].sort()) {
    signal.throwIfAborted()
    const didAnalyze = await compareEntry(
      input,
      before.get(key),
      after.get(key),
      facts,
      gaps,
      signal,
    )
    if (!didAnalyze) continue
    if (before.has(key)) baseParsed += 1
    if (after.has(key)) headParsed += 1
  }
  return { baseParsed, headParsed }
}

function coverageFor(
  initialCoverage: {
    base: TypeScriptSurfaceSideCoverage
    head: TypeScriptSurfaceSideCoverage
  },
  baseParsed: number,
  headParsed: number,
): { base: TypeScriptSurfaceSideCoverage; head: TypeScriptSurfaceSideCoverage } {
  return {
    base: emptyCoverage({ ...initialCoverage.base, parsedEntries: baseParsed }),
    head: emptyCoverage({ ...initialCoverage.head, parsedEntries: headParsed }),
  }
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
  const gaps = [...initialGaps]
  const facts: TypeScriptSurfaceFact[] = []
  const basePackages = readTypeScriptPackageSide(input, "base")
  const headPackages = readTypeScriptPackageSide(input, "head")
  gaps.push(...basePackages.gaps, ...headPackages.gaps)
  let parsed = { baseParsed: 0, headParsed: 0 }
  if (input.base.complete && input.head.complete) {
    parsed = await analyzeEntries(
      input,
      entryMap(basePackages),
      entryMap(headPackages),
      facts,
      gaps,
      signal,
    )
  }
  const { base, head } = coverageFor(initialCoverage, parsed.baseParsed, parsed.headParsed)
  return {
    comparisonID: input.comparison.comparisonID,
    tool: TYPESCRIPT_SURFACE_TOOL,
    status:
      gaps.length > 0
        ? parsed.baseParsed + parsed.headParsed > 0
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
    exports: facts,
  }
}
