import { collectTypeScriptSurfaceInput } from "./inputs.ts"
import { typeScriptSurfaceLimits } from "./provider.ts"
import { runTypeScriptReviewWorker } from "./language-service-client.ts"
import type {
  TypeScriptReviewWorkerRequest,
  TypeScriptReviewSideRequest,
} from "./language-service-protocol.ts"
import { readTypeScriptPackageSide, typeScriptPackageEntries } from "./package-entries.ts"
import {
  TYPESCRIPT_REVIEW_TOOL,
  type TypeScriptReviewResult,
  type TypeScriptSurfaceGap,
  type TypeScriptSurfaceOptions,
  type TypeScriptSurfaceReader,
} from "./types.ts"
import { SYMBOL_PARSER_VERSION } from "../../symbols/manifest.ts"

function hasConfig(input: TypeScriptReviewWorkerRequest["base"]): boolean {
  return input.files.some(
    (file) =>
      file.kind === "config" &&
      (file.path === "tsconfig.json" ||
        file.path.endsWith("/tsconfig.json") ||
        file.path === "jsconfig.json" ||
        file.path.endsWith("/jsconfig.json")),
  )
}

function sideRequest(
  input: NonNullable<Awaited<ReturnType<typeof collectTypeScriptSurfaceInput>>["input"]>,
  side: "base" | "head",
): TypeScriptReviewSideRequest {
  const packages = readTypeScriptPackageSide(input, side)
  return {
    side,
    revision: input[side].revision,
    complete: input[side].complete,
    files: input[side].files,
    entries: typeScriptPackageEntries(packages),
    gaps: packages.gaps,
  }
}

function workerRequest(
  input: NonNullable<Awaited<ReturnType<typeof collectTypeScriptSurfaceInput>>["input"]>,
): TypeScriptReviewWorkerRequest {
  return {
    comparison: input.comparison,
    base: sideRequest(input, "base"),
    head: sideRequest(input, "head"),
  }
}

function configurationGaps(
  input: TypeScriptReviewWorkerRequest | undefined,
): TypeScriptSurfaceGap[] {
  if (!input) return []
  const gaps: TypeScriptSurfaceGap[] = []
  if (!hasConfig(input.base)) gaps.push({ code: "configuration-unavailable", side: "base" })
  if (!hasConfig(input.head)) gaps.push({ code: "configuration-unavailable", side: "head" })
  return gaps
}

function allGaps(
  coverage: Awaited<ReturnType<typeof collectTypeScriptSurfaceInput>>,
  analysis: Awaited<ReturnType<typeof runTypeScriptReviewWorker>> | undefined,
  request: TypeScriptReviewWorkerRequest | undefined,
): TypeScriptSurfaceGap[] {
  const gaps = [...coverage.gaps, ...(analysis?.gaps ?? []), ...configurationGaps(request)]
  const unique = new Map<string, TypeScriptSurfaceGap>()
  for (const gap of gaps) {
    const key = [gap.code, gap.side ?? "", gap.path ?? "", gap.entry ?? ""].join("\0")
    unique.set(key, gap)
  }
  return [...unique.values()]
}

function hasSemanticFacts(
  analysis: Awaited<ReturnType<typeof runTypeScriptReviewWorker>> | undefined,
): boolean {
  return (
    (analysis?.surface.length ?? 0) > 0 ||
    (analysis?.callers.length ?? 0) > 0 ||
    (analysis?.diagnostics.length ?? 0) > 0
  )
}

function reviewStatus(
  gaps: readonly TypeScriptSurfaceGap[],
  analysis: Awaited<ReturnType<typeof runTypeScriptReviewWorker>> | undefined,
  baseAnalyzed: boolean,
  headAnalyzed: boolean,
): TypeScriptReviewResult["status"] {
  if (gaps.length === 0) return "complete"
  return hasSemanticFacts(analysis) || baseAnalyzed || headAnalyzed ? "partial" : "unavailable"
}

function sideCoverage(
  coverage: Awaited<ReturnType<typeof collectTypeScriptSurfaceInput>>["base"],
  configured: boolean,
  analyzed: boolean,
): TypeScriptReviewResult["coverage"]["base"] {
  return { ...coverage, configured, analyzed }
}

function reviewResult(
  comparisonID: string,
  coverage: Awaited<ReturnType<typeof collectTypeScriptSurfaceInput>>,
  analysis?: Awaited<ReturnType<typeof runTypeScriptReviewWorker>>,
): TypeScriptReviewResult {
  const request = coverage.input ? workerRequest(coverage.input) : undefined
  const gaps = allGaps(coverage, analysis, request)
  const baseConfigured = analysis?.base.configured ?? (request ? hasConfig(request.base) : false)
  const headConfigured = analysis?.head.configured ?? (request ? hasConfig(request.head) : false)
  const baseAnalyzed = analysis?.base.analyzed ?? false
  const headAnalyzed = analysis?.head.analyzed ?? false
  return {
    comparisonID,
    tool: TYPESCRIPT_REVIEW_TOOL,
    status: reviewStatus(gaps, analysis, baseAnalyzed, headAnalyzed),
    surface: analysis?.surface ?? [],
    callers: analysis?.callers ?? [],
    diagnostics: analysis?.diagnostics ?? [],
    coverage: {
      parser: SYMBOL_PARSER_VERSION,
      languageService: TYPESCRIPT_REVIEW_TOOL.version,
      base: sideCoverage(coverage.base, baseConfigured, baseAnalyzed),
      head: sideCoverage(coverage.head, headConfigured, headAnalyzed),
      gaps,
    },
  }
}

export async function analyzeTypeScriptReviewComparison(
  reader: TypeScriptSurfaceReader,
  options: TypeScriptSurfaceOptions = {},
): Promise<TypeScriptReviewResult> {
  const signal = options.signal ?? new AbortController().signal
  signal.throwIfAborted()
  const collected = await collectTypeScriptSurfaceInput(
    reader,
    typeScriptSurfaceLimits(options),
    signal,
  )
  signal.throwIfAborted()
  if (!collected.input) return reviewResult(collected.comparisonID, collected)
  if (!collected.input.base.complete || !collected.input.head.complete)
    return reviewResult(collected.comparisonID, collected)
  try {
    const analysis = await runTypeScriptReviewWorker(workerRequest(collected.input), signal)
    return reviewResult(collected.comparisonID, collected, analysis)
  } catch (error) {
    if (signal.aborted) throw error
    const failed: TypeScriptSurfaceGap = {
      code: "language-service-unavailable",
    }
    return reviewResult(collected.comparisonID, {
      ...collected,
      gaps: [...collected.gaps, failed],
    })
  }
}
