import ts from "typescript-ls"
import type {
  TypeScriptApiFact,
  TypeScriptCallerFact,
  TypeScriptSurfaceComparison,
  TypeScriptSurfacePin,
  TypeScriptSurfaceRange,
} from "./types.ts"
import type { TypeScriptProject } from "./language-service-project.ts"
import { absoluteSourcePath, relativeSourcePath } from "./language-service-project.ts"
import type { ApiExport, EntrySurface } from "./language-service-surface.ts"
import { entryKey } from "./package-entries.ts"
import {
  declarationAt,
  nodeAtPosition,
  rangeAt,
  sourceDeclaration,
  type DeclarationIdentity,
} from "./language-service-location.ts"

interface ReferenceSite {
  path: string
  range: TypeScriptSurfaceRange
  caller: DeclarationIdentity
  isImport: boolean
}

function isImportSite(source: ts.SourceFile, start: number): boolean {
  const token = nodeAtPosition(source, start)
  for (let current: ts.Node | undefined = token; current; current = current.parent) {
    if (ts.isImportDeclaration(current) || ts.isExportDeclaration(current)) return true
    if (ts.isStatement(current)) return false
  }
  return false
}

function sourceFile(project: TypeScriptProject, path: string): ts.SourceFile | undefined {
  const text = project.sources.get(absoluteSourcePath(path))
  return text === undefined
    ? undefined
    : (project.service.getProgram()?.getSourceFile(absoluteSourcePath(path)) ??
        ts.createSourceFile(absoluteSourcePath(path), text, ts.ScriptTarget.Latest, true))
}

function referenceSites(project: TypeScriptProject, target: ApiExport): ReferenceSite[] {
  const absolute = absoluteSourcePath(target.queryPath)
  let references: ts.ReferencedSymbol[] | undefined
  try {
    references = project.service.findReferences(absolute, target.queryPosition)
  } catch {
    return []
  }
  const sites: ReferenceSite[] = []
  for (const group of references ?? []) {
    for (const reference of group.references) {
      if (reference.isDefinition) continue
      const path = relativeSourcePath(reference.fileName)
      if (!path) continue
      const source = sourceFile(project, path)
      if (!source) continue
      sites.push({
        path,
        range: rangeAt(source, reference.textSpan.start, reference.textSpan.length),
        caller: declarationAt(source, reference.textSpan.start),
        isImport: isImportSite(source, reference.textSpan.start),
      })
    }
  }
  return sites
}

function entrySpecifier(target: ApiExport): string {
  return target.entry.subpath === "."
    ? target.entry.packageName
    : `${target.entry.packageName}${target.entry.subpath.slice(1)}`
}

function moduleTargetsEntry(
  project: TypeScriptProject,
  target: ApiExport,
  sourcePath: string,
  specifier: string,
): boolean {
  if (!target.entry.targetPath) return false
  const resolved = project.resolveModule(specifier, absoluteSourcePath(sourcePath))
  if (resolved) return resolved === absoluteSourcePath(target.entry.targetPath)
  return specifier === entrySpecifier(target)
}

function importedNames(node: ts.ImportDeclaration): ts.ImportSpecifier[] {
  const bindings = node.importClause?.namedBindings
  return bindings && ts.isNamedImports(bindings) ? [...bindings.elements] : []
}

function sameExportName(node: ts.ImportSpecifier, exportName: string): boolean {
  return (node.propertyName?.text ?? node.name.text) === exportName
}

function importedReferenceSites(
  project: TypeScriptProject,
  source: ts.SourceFile,
  localName: ts.Identifier,
): ReferenceSite[] {
  const sourcePath = relativeSourcePath(source.fileName)
  if (!sourcePath) return []
  let references: ts.ReferencedSymbol[] | undefined
  try {
    references = project.service.findReferences(source.fileName, localName.getStart(source))
  } catch {
    return []
  }
  const sites: ReferenceSite[] = []
  for (const group of references ?? []) {
    for (const reference of group.references) {
      if (reference.isDefinition || reference.fileName !== source.fileName) continue
      sites.push({
        path: sourcePath,
        range: rangeAt(source, reference.textSpan.start, reference.textSpan.length),
        caller: declarationAt(source, reference.textSpan.start),
        isImport: isImportSite(source, reference.textSpan.start),
      })
    }
  }
  return sites
}

function heuristicSites(project: TypeScriptProject, target: ApiExport): ReferenceSite[] {
  const sites: ReferenceSite[] = []
  for (const [path, text] of project.sources) {
    const source =
      project.service.getProgram()?.getSourceFile(path) ??
      ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
    ts.forEachChild(source, (node) => {
      if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) return
      const moduleSpecifier = node.moduleSpecifier.text
      const sourcePath = relativeSourcePath(source.fileName)
      if (!sourcePath || !moduleTargetsEntry(project, target, sourcePath, moduleSpecifier)) return
      for (const binding of importedNames(node)) {
        if (!sameExportName(binding, target.name)) continue
        const references = importedReferenceSites(project, source, binding.name)
        sites.push(
          ...(references.length > 0
            ? references
            : [
                {
                  path: sourcePath,
                  range: rangeAt(
                    source,
                    binding.name.getStart(source),
                    binding.name.getWidth(source),
                  ),
                  caller: declarationAt(source, binding.name.getStart(source)),
                  isImport: true,
                },
              ]),
        )
      }
    })
  }
  return sites
}

function ambiguousImportFiles(project: TypeScriptProject): Set<string> {
  const ambiguous = new Set<string>()
  for (const [path, text] of project.sources) {
    const source =
      project.service.getProgram()?.getSourceFile(path) ??
      ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
    const moduleByLocalName = new Map<string, string>()
    ts.forEachChild(source, (node) => {
      if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) return
      for (const binding of importedNames(node)) {
        const localName = binding.name.text
        const currentModule = node.moduleSpecifier.text
        const previousModule = moduleByLocalName.get(localName)
        if (previousModule !== undefined && previousModule !== currentModule) {
          ambiguous.add(path)
          continue
        }
        moduleByLocalName.set(localName, currentModule)
      }
    })
  }
  return ambiguous
}

function declarationForCaller(
  project: TypeScriptProject,
  path: string,
  qualifiedName: string,
): DeclarationIdentity | undefined {
  const source = sourceFile(project, path)
  return source ? sourceDeclaration(source, qualifiedName) : undefined
}

function callerChanged(base: TypeScriptProject, site: ReferenceSite): boolean {
  const before = declarationForCaller(base, site.path, site.caller.qualifiedName)
  return !before || before.hash !== site.caller.hash
}

function callerPin(
  comparison: TypeScriptSurfaceComparison,
  head: TypeScriptProject,
  site: ReferenceSite,
): TypeScriptSurfacePin {
  return {
    comparisonID: comparison.comparisonID,
    side: "head",
    revision: comparison.headRevision,
    path: site.path,
    range: site.range,
  }
}

function callerFact(
  comparison: TypeScriptSurfaceComparison,
  base: TypeScriptProject,
  head: TypeScriptProject,
  api: TypeScriptApiFact,
  site: ReferenceSite,
  provenance: TypeScriptCallerFact["provenance"],
): TypeScriptCallerFact {
  return {
    change: callerChanged(base, site) ? "caller-changed" : "caller-unchanged",
    provenance,
    packageName: api.packageName,
    entry: api.entry,
    name: api.name ?? "<unknown>",
    pin: callerPin(comparison, head, site),
    related: [api.pin],
  }
}

function headTargetsForFact(
  fact: TypeScriptApiFact,
  baseSurface: EntrySurface,
  headSurface: EntrySurface,
): ApiExport | undefined {
  const key = `${fact.packageName}\0${fact.entry}`
  if (fact.change === "signature-changed") return headSurface.get(key)?.get(fact.name ?? "")
  if (fact.change === "export-removed") return baseSurface.get(key)?.get(fact.name ?? "")
  return undefined
}

function relevantReferenceSites(project: TypeScriptProject, target: ApiExport): ReferenceSite[] {
  const exact = referenceSites(project, target)
  const references = exact.filter((site) => !site.isImport)
  return references.length > 0 ? references : exact
}

function deduplicateSites(sites: readonly ReferenceSite[]): ReferenceSite[] {
  const found = new Map<string, ReferenceSite>()
  for (const site of sites) {
    const key = `${site.path}\0${site.range.startLine}\0${site.range.startCol}\0${site.range.endCol}`
    const previous = found.get(key)
    if (!previous || (previous.isImport && !site.isImport)) found.set(key, site)
  }
  return [...found.values()]
}

export function collectCallerFacts(
  comparison: TypeScriptSurfaceComparison,
  base: TypeScriptProject,
  head: TypeScriptProject,
  baseSurface: EntrySurface,
  headSurface: EntrySurface,
  apiFacts: readonly TypeScriptApiFact[],
): TypeScriptCallerFact[] {
  const facts: TypeScriptCallerFact[] = []
  const ambiguousFiles = ambiguousImportFiles(head)
  for (const api of apiFacts) {
    const target = headTargetsForFact(api, baseSurface, headSurface)
    if (!target) continue
    const headSites =
      api.change === "signature-changed"
        ? relevantReferenceSites(head, target).filter(
            (site) => !ambiguousFiles.has(absoluteSourcePath(site.path)),
          )
        : []
    const imported = heuristicSites(head, target)
    for (const site of deduplicateSites([...headSites, ...imported])) {
      const provenance = headSites.includes(site) ? "language-service" : "import-name"
      facts.push(callerFact(comparison, base, head, api, site, provenance))
    }
  }
  return facts.sort(
    (left, right) =>
      left.pin.path.localeCompare(right.pin.path) ||
      (left.pin.range?.startLine ?? 0) - (right.pin.range?.startLine ?? 0) ||
      left.name.localeCompare(right.name),
  )
}
