import type {
  TypeScriptReviewWorkerRequest,
  TypeScriptReviewWorkerResponse,
} from "./language-service-protocol.ts"
import type { TypeScriptSurfaceComparison, TypeScriptSurfaceInput } from "./types.ts"
import { readTypeScriptPackageSide } from "./package-entries.ts"
import { createTypeScriptProject } from "./language-service-project.ts"
import { collectIntroducedDiagnostics } from "./language-service-diagnostics.ts"
import { collectEntrySurface, compareEntrySurfaces } from "./language-service-surface.ts"
import { collectCallerFacts } from "./language-service-references.ts"

function hasPackageGaps(request: TypeScriptReviewWorkerRequest): boolean {
  return request.base.gaps.length > 0 || request.head.gaps.length > 0
}

function inputComplete(request: TypeScriptReviewWorkerRequest): boolean {
  return request.base.complete && request.head.complete
}

function usableProjectConfiguration(
  base: ReturnType<typeof createTypeScriptProject>,
  head: ReturnType<typeof createTypeScriptProject>,
): boolean {
  return base.configValid && head.configValid
}

function emptyResponse(
  request: TypeScriptReviewWorkerRequest,
  base: ReturnType<typeof createTypeScriptProject>,
  head: ReturnType<typeof createTypeScriptProject>,
  diagnostics: ReturnType<typeof collectIntroducedDiagnostics>,
): TypeScriptReviewWorkerResponse {
  return {
    surface: [],
    callers: [],
    diagnostics: diagnostics.facts,
    base: { configured: base.configured, analyzed: false },
    head: { configured: head.configured, analyzed: false },
    gaps: [...request.base.gaps, ...request.head.gaps, ...diagnostics.gaps],
  }
}

function canCompareSurface(
  request: TypeScriptReviewWorkerRequest,
  base: ReturnType<typeof createTypeScriptProject>,
  head: ReturnType<typeof createTypeScriptProject>,
): boolean {
  return (
    inputComplete(request) && !hasPackageGaps(request) && usableProjectConfiguration(base, head)
  )
}

export function analyzeTypeScriptReviewWorker(
  request: TypeScriptReviewWorkerRequest,
): TypeScriptReviewWorkerResponse {
  const base = createTypeScriptProject(request.base)
  const head = createTypeScriptProject(request.head)
  const diagnostics = collectIntroducedDiagnostics(request.comparison, base, head)
  const gaps = [...request.base.gaps, ...request.head.gaps, ...diagnostics.gaps]
  if (!inputComplete(request) || !usableProjectConfiguration(base, head))
    return emptyResponse(request, base, head, diagnostics)
  return completeResponseWithState(request, base, head, diagnostics, gaps)
}

function completeResponseWithState(
  request: TypeScriptReviewWorkerRequest,
  base: ReturnType<typeof createTypeScriptProject>,
  head: ReturnType<typeof createTypeScriptProject>,
  diagnostics: ReturnType<typeof collectIntroducedDiagnostics>,
  gaps: TypeScriptReviewWorkerResponse["gaps"],
): TypeScriptReviewWorkerResponse {
  if (!canCompareSurface(request, base, head))
    return emptyResponse(request, base, head, diagnostics)
  const before = collectEntrySurface(request.comparison, "base", base)
  const after = collectEntrySurface(request.comparison, "head", head)
  const surface = compareEntrySurfaces(request.comparison, base, head, before, after)
  const callers = collectCallerFacts(request.comparison, base, head, before, after, surface)
  return {
    surface,
    callers,
    diagnostics: diagnostics.facts,
    base: { configured: base.configured, analyzed: true },
    head: { configured: head.configured, analyzed: true },
    gaps,
  }
}
