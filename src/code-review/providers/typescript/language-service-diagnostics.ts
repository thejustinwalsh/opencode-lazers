import ts from "typescript-ls"
import type {
  TypeScriptDiagnosticFact,
  TypeScriptSurfaceComparison,
  TypeScriptSurfaceGap,
  TypeScriptSurfacePin,
  TypeScriptSurfaceSide,
} from "./types.ts"
import type { TypeScriptProject } from "./language-service-project.ts"
import { absoluteSourcePath, relativeSourcePath } from "./language-service-project.ts"
import { declarationAt, rangeAt } from "./language-service-location.ts"

interface DiagnosticRecord {
  code: number
  message: string
  path: string
  range: TypeScriptSurfacePin["range"]
  symbol: string
}

interface DiagnosticSideResult {
  records: DiagnosticRecord[]
  gaps: TypeScriptSurfaceGap[]
}

const DEPENDENCY_CODES = new Set([2307, 2688, 2792, 6053, 7016])

function normalizedMessage(diagnostic: ts.Diagnostic): string {
  return (
    ts
      .flattenDiagnosticMessageText(diagnostic.messageText, "\n")
      .split("\n")[0]
      ?.replace(/\s+/g, " ")
      .trim() ?? ""
  )
}

function diagnosticRange(diagnostic: ts.Diagnostic): TypeScriptSurfacePin["range"] {
  if (!diagnostic.file) return undefined
  return rangeAt(diagnostic.file, diagnostic.start ?? 0, diagnostic.length ?? 1)
}

function diagnosticSymbol(diagnostic: ts.Diagnostic): string {
  if (!diagnostic.file) return "<project>"
  return declarationAt(diagnostic.file, diagnostic.start ?? 0).qualifiedName
}

function diagnosticRecord(diagnostic: ts.Diagnostic): DiagnosticRecord | undefined {
  const path = diagnostic.file ? relativeSourcePath(diagnostic.file.fileName) : undefined
  const range = diagnosticRange(diagnostic)
  if (!path || !range || diagnostic.category !== ts.DiagnosticCategory.Error) return undefined
  return {
    code: diagnostic.code,
    message: normalizedMessage(diagnostic),
    path,
    range,
    symbol: diagnosticSymbol(diagnostic),
  }
}

function diagnosticsForFile(project: TypeScriptProject, fileName: string): ts.Diagnostic[] {
  try {
    return [
      ...project.service.getSyntacticDiagnostics(fileName),
      ...project.service.getSemanticDiagnostics(fileName),
    ]
  } catch {
    return []
  }
}

function projectSourceFiles(project: TypeScriptProject): string[] {
  return (project.service.getProgram()?.getSourceFiles() ?? [])
    .map((source) => source.fileName)
    .filter((path) => project.sources.has(absoluteSourcePath(relativeSourcePath(path) ?? "")))
}

function diagnosticIdentity(diagnostic: DiagnosticRecord): string {
  return [diagnostic.path, diagnostic.code, diagnostic.message, diagnostic.symbol].join("\0")
}

function scanDiagnostics(
  project: TypeScriptProject,
  side: TypeScriptSurfaceSide,
): DiagnosticSideResult {
  const records: DiagnosticRecord[] = []
  const gaps: TypeScriptSurfaceGap[] = []
  for (const fileName of projectSourceFiles(project)) {
    for (const diagnostic of diagnosticsForFile(project, fileName)) {
      if (DEPENDENCY_CODES.has(diagnostic.code)) {
        const path = relativeSourcePath(fileName)
        gaps.push({
          code: "dependencies-unavailable",
          side,
          path,
        })
      }
      const record = diagnosticRecord(diagnostic)
      if (record) records.push(record)
    }
  }
  return { records, gaps }
}

function pinDiagnostic(
  comparison: TypeScriptSurfaceComparison,
  diagnostic: DiagnosticRecord,
): TypeScriptSurfacePin {
  return {
    comparisonID: comparison.comparisonID,
    side: "head",
    revision: comparison.headRevision,
    path: diagnostic.path,
    ...(diagnostic.range ? { range: diagnostic.range } : {}),
  }
}

function introducedFact(
  comparison: TypeScriptSurfaceComparison,
  diagnostic: DiagnosticRecord,
): TypeScriptDiagnosticFact {
  return {
    change: "type-error-introduced",
    compilerCode: diagnostic.code,
    category: "error",
    message: diagnostic.message.slice(0, 2000),
    ...(diagnostic.symbol === "<module>" || diagnostic.symbol === "<project>"
      ? {}
      : { symbol: diagnostic.symbol }),
    pin: pinDiagnostic(comparison, diagnostic),
    related: [],
  }
}

function hasDependencyGaps(result: DiagnosticSideResult): boolean {
  return result.gaps.length > 0
}

function configGaps(base: TypeScriptProject, head: TypeScriptProject): TypeScriptSurfaceGap[] {
  const gaps: TypeScriptSurfaceGap[] = []
  if (base.configurationGap) gaps.push({ code: base.configurationGap, side: "base" })
  if (head.configurationGap) gaps.push({ code: head.configurationGap, side: "head" })
  return gaps
}

function matchingBaseline(baseline: ReadonlySet<string>, diagnostic: DiagnosticRecord): boolean {
  return baseline.has(diagnosticIdentity(diagnostic))
}

export function collectIntroducedDiagnostics(
  comparison: TypeScriptSurfaceComparison,
  base: TypeScriptProject,
  head: TypeScriptProject,
): { facts: TypeScriptDiagnosticFact[]; gaps: TypeScriptSurfaceGap[] } {
  const gaps = configGaps(base, head)
  if (!base.configured || !head.configured || !base.configValid || !head.configValid)
    return { facts: [], gaps }
  const baseline = scanDiagnostics(base, "base")
  const current = scanDiagnostics(head, "head")
  gaps.push(...baseline.gaps, ...current.gaps)
  if (hasDependencyGaps(baseline) || hasDependencyGaps(current)) return { facts: [], gaps }
  const identities = new Set(baseline.records.map(diagnosticIdentity))
  const facts = current.records
    .filter((diagnostic) => !matchingBaseline(identities, diagnostic))
    .map((diagnostic) => introducedFact(comparison, diagnostic))
  return { facts, gaps }
}
