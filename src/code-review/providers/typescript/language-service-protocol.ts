import type {
  ParsedTypeScriptEntry,
  TypeScriptApiFact,
  TypeScriptCallerFact,
  TypeScriptDiagnosticFact,
  TypeScriptSurfaceComparison,
  TypeScriptSurfaceGap,
  TypeScriptSurfaceInputFile,
  TypeScriptSurfaceSide,
} from "./types.ts"

export interface TypeScriptReviewSideRequest {
  side: TypeScriptSurfaceSide
  revision: string
  complete: boolean
  files: readonly TypeScriptSurfaceInputFile[]
  entries: readonly ParsedTypeScriptEntry[]
  gaps: readonly TypeScriptSurfaceGap[]
}

export interface TypeScriptReviewWorkerRequest {
  comparison: TypeScriptSurfaceComparison
  base: TypeScriptReviewSideRequest
  head: TypeScriptReviewSideRequest
}

export interface TypeScriptReviewWorkerResponse {
  surface: TypeScriptApiFact[]
  callers: TypeScriptCallerFact[]
  diagnostics: TypeScriptDiagnosticFact[]
  base: { configured: boolean; analyzed: boolean }
  head: { configured: boolean; analyzed: boolean }
  gaps: TypeScriptSurfaceGap[]
}

export type TypeScriptReviewWorkerMessage =
  | { id: number; request: TypeScriptReviewWorkerRequest }
  | { id: number; ok: true; result: TypeScriptReviewWorkerResponse }
  | { id: number; ok: false }
