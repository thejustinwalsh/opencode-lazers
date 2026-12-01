import { createHash } from "node:crypto"
import ts from "typescript-ls"
import type {
  ParsedTypeScriptEntry,
  TypeScriptApiFact,
  TypeScriptSurfaceComparison,
  TypeScriptSurfacePin,
  TypeScriptSurfaceSide,
} from "./types.ts"
import { entryKey, packageEntryPin } from "./package-entries.ts"
import {
  absoluteSourcePath,
  relativeSourcePath,
  type TypeScriptProject,
} from "./language-service-project.ts"

export interface ApiExport {
  entry: ParsedTypeScriptEntry
  name: string
  declarationKind: string
  signatureHash: string
  pin: TypeScriptSurfacePin
  queryPath: string
  queryPosition: number
}

export type EntrySurface = Map<string, Map<string, ApiExport>>

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

function typeSymbol(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
  if (!(symbol.flags & ts.SymbolFlags.Alias)) return symbol
  try {
    return checker.getAliasedSymbol(symbol)
  } catch {
    return symbol
  }
}

function namedNode(node: ts.Declaration): ts.Node | undefined {
  return (node as ts.NamedDeclaration).name
}

function rangeForNode(node: ts.Node): TypeScriptSurfacePin["range"] {
  const source = node.getSourceFile()
  const start = source.getLineAndCharacterOfPosition(node.getStart(source))
  const end = source.getLineAndCharacterOfPosition(node.getEnd())
  return {
    startLine: start.line + 1,
    startCol: start.character,
    endLine: end.line + 1,
    endCol: end.character,
  }
}

function declarationPin(
  comparison: TypeScriptSurfaceComparison,
  side: TypeScriptSurfaceSide,
  entry: ParsedTypeScriptEntry,
  declaration: ts.Declaration,
): TypeScriptSurfacePin {
  const sourcePath = relativeSourcePath(declaration.getSourceFile().fileName)
  if (!sourcePath) return packageEntryPin(entry)
  const name = namedNode(declaration) ?? declaration
  return {
    comparisonID: comparison.comparisonID,
    side,
    revision: side === "base" ? comparison.baseRevision : comparison.headRevision,
    path: sourcePath,
    range: rangeForNode(name),
  }
}

function signatureHash(
  checker: ts.TypeChecker,
  symbol: ts.Symbol,
  declaration: ts.Declaration,
): string {
  const resolved = typeSymbol(checker, symbol)
  const location = resolved.valueDeclaration ?? resolved.declarations?.[0] ?? declaration
  const type =
    resolved.flags & ts.SymbolFlags.Value
      ? checker.getTypeOfSymbolAtLocation(resolved, location)
      : checker.getDeclaredTypeOfSymbol(resolved)
  const shape = checker.typeToString(
    type,
    location,
    ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseFullyQualifiedType,
  )
  return digest(`${resolved.flags}\0${shape.replace(/\s+/g, " ").trim()}`)
}

function declarationForExport(symbol: ts.Symbol): ts.Declaration | undefined {
  return symbol.valueDeclaration ?? symbol.declarations?.[0]
}

function moduleExports(project: TypeScriptProject, entry: ParsedTypeScriptEntry): ts.Symbol[] {
  if (!entry.targetPath) return []
  const program = project.service.getProgram()
  const source = program?.getSourceFile(absoluteSourcePath(entry.targetPath))
  const checker = program?.getTypeChecker()
  const moduleSymbol = source && checker?.getSymbolAtLocation(source)
  return moduleSymbol && checker ? checker.getExportsOfModule(moduleSymbol) : []
}

function apiExport(
  comparison: TypeScriptSurfaceComparison,
  side: TypeScriptSurfaceSide,
  project: TypeScriptProject,
  entry: ParsedTypeScriptEntry,
  symbol: ts.Symbol,
): ApiExport | undefined {
  const program = project.service.getProgram()
  const checker = program?.getTypeChecker()
  const declaration = declarationForExport(symbol)
  if (!program || !checker || !declaration) return undefined
  const resolvedDeclaration = declarationForExport(typeSymbol(checker, symbol)) ?? declaration
  const queryDeclaration = symbol.declarations?.[0] ?? declaration
  const queryName = namedNode(queryDeclaration)
  const queryPath = relativeSourcePath(queryDeclaration.getSourceFile().fileName)
  const actualPath = relativeSourcePath(resolvedDeclaration.getSourceFile().fileName)
  const pin = actualPath
    ? declarationPin(comparison, side, entry, resolvedDeclaration)
    : packageEntryPin(entry)
  if (!queryPath) return undefined
  return {
    entry,
    name: symbol.getName(),
    declarationKind: ts.SyntaxKind[resolvedDeclaration.kind] ?? "unknown",
    signatureHash: signatureHash(checker, symbol, resolvedDeclaration),
    pin,
    queryPath,
    queryPosition: (queryName ?? queryDeclaration).getStart(queryDeclaration.getSourceFile()),
  }
}

export function collectEntrySurface(
  comparison: TypeScriptSurfaceComparison,
  side: TypeScriptSurfaceSide,
  project: TypeScriptProject,
): EntrySurface {
  const surface: EntrySurface = new Map()
  for (const entry of project.entries) {
    if (!entry.targetPath) continue
    const exports = new Map<string, ApiExport>()
    for (const symbol of moduleExports(project, entry)) {
      const exported = apiExport(comparison, side, project, entry, symbol)
      if (exported) exports.set(exported.name, exported)
    }
    surface.set(entryKey(entry), exports)
  }
  return surface
}

function entryByKey(project: TypeScriptProject, key: string): ParsedTypeScriptEntry | undefined {
  return project.entries.find((entry) => entryKey(entry) === key)
}

function addEntryChange(
  comparison: TypeScriptSurfaceComparison,
  key: string,
  before: EntrySurface,
  after: EntrySurface,
  base: TypeScriptProject,
  head: TypeScriptProject,
  facts: TypeScriptApiFact[],
): void {
  const beforeEntry = entryByKey(base, key)
  const afterEntry = entryByKey(head, key)
  if (!beforeEntry && afterEntry) {
    facts.push(entryFact(comparison, "head", afterEntry, "entry-added"))
    addAllExports(comparison, "head", afterEntry, after.get(key), "export-added", facts)
    return
  }
  if (beforeEntry && !afterEntry) {
    facts.push(entryFact(comparison, "base", beforeEntry, "entry-removed"))
    addAllExports(comparison, "base", beforeEntry, before.get(key), "export-removed", facts)
    return
  }
  if (beforeEntry && afterEntry)
    compareExports(comparison, beforeEntry, afterEntry, before.get(key), after.get(key), facts)
}

function entryFact(
  comparison: TypeScriptSurfaceComparison,
  side: TypeScriptSurfaceSide,
  entry: ParsedTypeScriptEntry,
  change: "entry-added" | "entry-removed",
): TypeScriptApiFact {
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

function addAllExports(
  comparison: TypeScriptSurfaceComparison,
  side: TypeScriptSurfaceSide,
  entry: ParsedTypeScriptEntry,
  exports: Map<string, ApiExport> | undefined,
  change: "export-added" | "export-removed",
  facts: TypeScriptApiFact[],
): void {
  for (const exported of exports?.values() ?? [])
    facts.push(exportFact(comparison, side, entry, exported, change))
}

function exportFact(
  comparison: TypeScriptSurfaceComparison,
  side: TypeScriptSurfaceSide,
  entry: ParsedTypeScriptEntry,
  exported: ApiExport,
  change: "export-added" | "export-removed",
): TypeScriptApiFact {
  return {
    change,
    rule: "language-service-export",
    provenance: "typescript-language-service",
    packageName: entry.packageName,
    entry: entry.subpath,
    name: exported.name,
    declarationKind: exported.declarationKind,
    pin: exported.pin,
    related: [packageEntryPin(entry)],
  }
}

function compareExports(
  comparison: TypeScriptSurfaceComparison,
  beforeEntry: ParsedTypeScriptEntry,
  afterEntry: ParsedTypeScriptEntry,
  before: Map<string, ApiExport> | undefined,
  after: Map<string, ApiExport> | undefined,
  facts: TypeScriptApiFact[],
): void {
  const old = before ?? new Map()
  const current = after ?? new Map()
  for (const [name, exported] of old) {
    const next = current.get(name)
    if (!next) {
      facts.push(exportFact(comparison, "base", beforeEntry, exported, "export-removed"))
      continue
    }
    if (exported.signatureHash !== next.signatureHash)
      facts.push(signatureFact(comparison, beforeEntry, afterEntry, exported, next))
  }
  for (const [name, exported] of current)
    if (!old.has(name))
      facts.push(exportFact(comparison, "head", afterEntry, exported, "export-added"))
}

function signatureFact(
  comparison: TypeScriptSurfaceComparison,
  beforeEntry: ParsedTypeScriptEntry,
  afterEntry: ParsedTypeScriptEntry,
  before: ApiExport,
  after: ApiExport,
): TypeScriptApiFact {
  return {
    change: "signature-changed",
    rule: "language-service-signature",
    provenance: "typescript-language-service",
    packageName: afterEntry.packageName,
    entry: afterEntry.subpath,
    name: after.name,
    declarationKind: after.declarationKind,
    signatureHash: { base: before.signatureHash, head: after.signatureHash },
    pin: after.pin,
    related: [before.pin, packageEntryPin(beforeEntry), packageEntryPin(afterEntry)],
  }
}

export function compareEntrySurfaces(
  comparison: TypeScriptSurfaceComparison,
  base: TypeScriptProject,
  head: TypeScriptProject,
  before: EntrySurface,
  after: EntrySurface,
): TypeScriptApiFact[] {
  const facts: TypeScriptApiFact[] = []
  const keys = new Set([...before.keys(), ...after.keys()])
  for (const key of [...keys].sort())
    addEntryChange(comparison, key, before, after, base, head, facts)
  return facts
}
