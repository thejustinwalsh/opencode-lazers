import type { InternalSymbolFact } from "../../symbols/worker-protocol.ts"
import {
  SYMBOL_EXTRACTOR_VERSION,
  SYMBOL_GRAMMARS,
  SYMBOL_PARSER_VERSION,
} from "../../symbols/manifest.ts"

export const TYPESCRIPT_SURFACE_VERSION = [
  SYMBOL_PARSER_VERSION,
  `typescript:${SYMBOL_GRAMMARS.typescript.version}`,
  `tsx:${SYMBOL_GRAMMARS.tsx.version}`,
  `javascript:${SYMBOL_GRAMMARS.javascript.version}`,
  SYMBOL_EXTRACTOR_VERSION,
  "package-surface@2",
].join(";")
export const TYPESCRIPT_SURFACE_TOOL = {
  name: "tree-sitter-typescript",
  version: TYPESCRIPT_SURFACE_VERSION,
} as const

export type TypeScriptSurfaceSide = "base" | "head"

export interface TypeScriptSurfaceRange {
  startLine: number
  startCol: number
  endLine: number
  endCol: number
}

export interface TypeScriptSurfacePin {
  comparisonID: string
  side: TypeScriptSurfaceSide
  revision: string
  path: string
  range?: TypeScriptSurfaceRange
}

export interface TypeScriptSurfaceComparison {
  comparisonID: string
  baseRevision: string
  headRevision: string
}

export interface TypeScriptSurfaceInventoryFile {
  path: string
  kind: "source" | "package"
}

export interface TypeScriptSurfaceInventory {
  comparisonID: string
  side: TypeScriptSurfaceSide
  revision: string
  files: readonly TypeScriptSurfaceInventoryFile[]
  complete: boolean
  omittedFiles?: number
}

export interface TypeScriptSurfaceCapturedText {
  comparisonID: string
  side: TypeScriptSurfaceSide
  revision: string
  path: string
  text: string
}

export interface TypeScriptSurfaceReader {
  readComparison(signal: AbortSignal): Promise<TypeScriptSurfaceComparison | undefined>
  readInventory(
    comparisonID: string,
    side: TypeScriptSurfaceSide,
    signal: AbortSignal,
  ): Promise<TypeScriptSurfaceInventory>
  readText(
    comparisonID: string,
    side: TypeScriptSurfaceSide,
    path: string,
    signal: AbortSignal,
  ): Promise<TypeScriptSurfaceCapturedText | undefined>
}

export type TypeScriptSurfaceGapCode =
  | "comparison-unavailable"
  | "inventory-incomplete"
  | "input-unavailable"
  | "input-mismatch"
  | "input-limit"
  | "manifest-invalid"
  | "entry-unresolved"
  | "syntax-unavailable"
  | "star-reexport-unresolved"
  | "signature-not-represented"
  | "export-syntax-unrepresented"

export interface TypeScriptSurfaceGap {
  code: TypeScriptSurfaceGapCode
  side?: TypeScriptSurfaceSide
  path?: string
  entry?: string
}

export interface TypeScriptSurfaceSideCoverage {
  inventoryFiles: number
  suppliedFiles: number
  complete: boolean
  parsedEntries: number
}

export interface TypeScriptSurfaceCoverage {
  parser: string
  grammars: readonly string[]
  base: TypeScriptSurfaceSideCoverage
  head: TypeScriptSurfaceSideCoverage
  gaps: readonly TypeScriptSurfaceGap[]
}

export type TypeScriptSurfaceChange =
  "entry-added" | "entry-removed" | "export-added" | "export-removed" | "declaration-shape-changed"

export interface TypeScriptSurfaceFact {
  change: TypeScriptSurfaceChange
  rule: "package-entry" | "tree-sitter-export-name" | "tree-sitter-declaration-shape"
  provenance: "package-manifest" | "tree-sitter"
  packageName: string
  entry: string
  name?: string
  declarationKind?: string
  syntaxShape?: { base: string; head: string }
  pin: TypeScriptSurfacePin
  related: readonly TypeScriptSurfacePin[]
}

export interface TypeScriptSurfaceResult {
  comparisonID: string
  tool: typeof TYPESCRIPT_SURFACE_TOOL
  status: "complete" | "partial" | "unavailable"
  coverage: TypeScriptSurfaceCoverage
  exports: readonly TypeScriptSurfaceFact[]
}

export interface TypeScriptSurfaceLimits {
  maxFilesPerSide: number
  maxFileBytes: number
  maxTotalBytes: number
}

export const DEFAULT_TYPESCRIPT_SURFACE_LIMITS: TypeScriptSurfaceLimits = {
  maxFilesPerSide: 2_000,
  maxFileBytes: 2 * 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
}

export interface TypeScriptSurfaceOptions {
  signal?: AbortSignal
  limits?: Partial<TypeScriptSurfaceLimits>
}

export interface TypeScriptSurfaceInputFile extends TypeScriptSurfaceInventoryFile {
  text: string
}

export interface TypeScriptSurfaceSideInput {
  side: TypeScriptSurfaceSide
  revision: string
  files: readonly TypeScriptSurfaceInputFile[]
  complete: boolean
  inventoryFiles: number
  omittedFiles: readonly TypeScriptSurfaceInventoryFile[]
}

export interface TypeScriptSurfaceInput {
  comparison: TypeScriptSurfaceComparison
  base: TypeScriptSurfaceSideInput
  head: TypeScriptSurfaceSideInput
}

export interface ParsedTypeScriptEntry {
  packageName: string
  manifestPath: string
  subpath: string
  targetPath: string | undefined
  pin: TypeScriptSurfacePin
}

export interface ParsedTypeScriptSource {
  state: "parsed" | "syntax-error" | "no-grammar" | "unavailable"
  facts: InternalSymbolFact[]
  exportSyntaxIncomplete?: true
}
