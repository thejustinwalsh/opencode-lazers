import { collectTypeScriptSurfaceInput } from "./inputs.ts"
import { compareTypeScriptSurface } from "./surface.ts"
import {
  DEFAULT_TYPESCRIPT_SURFACE_LIMITS,
  TYPESCRIPT_SURFACE_TOOL,
  type TypeScriptSurfaceOptions,
  type TypeScriptSurfaceReader,
  type TypeScriptSurfaceResult,
} from "./types.ts"
import { SYMBOL_GRAMMARS, SYMBOL_PARSER_VERSION } from "../../symbols/manifest.ts"

export function typeScriptSurfaceLimits(options: TypeScriptSurfaceOptions) {
  const limits = { ...DEFAULT_TYPESCRIPT_SURFACE_LIMITS, ...options.limits }
  if (
    !Number.isSafeInteger(limits.maxFilesPerSide) ||
    limits.maxFilesPerSide < 1 ||
    !Number.isSafeInteger(limits.maxFileBytes) ||
    limits.maxFileBytes < 1 ||
    !Number.isSafeInteger(limits.maxTotalBytes) ||
    limits.maxTotalBytes < 1
  )
    throw new Error("Invalid TypeScript surface input limits")
  return limits
}

function emptyResult(
  comparisonID: string,
  base: Awaited<ReturnType<typeof collectTypeScriptSurfaceInput>>["base"],
  head: Awaited<ReturnType<typeof collectTypeScriptSurfaceInput>>["head"],
  gaps: Awaited<ReturnType<typeof collectTypeScriptSurfaceInput>>["gaps"],
): TypeScriptSurfaceResult {
  return {
    comparisonID,
    tool: TYPESCRIPT_SURFACE_TOOL,
    status: "unavailable",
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
    exports: [],
  }
}

/**
 * Compare package-entry and exported-declaration syntax over one immutable captured comparison.
 * This deliberately reports Tree-sitter facts only; it does not claim type resolution or caller reach.
 */
export async function analyzeTypeScriptSurfaceComparison(
  reader: TypeScriptSurfaceReader,
  options: TypeScriptSurfaceOptions = {},
): Promise<TypeScriptSurfaceResult> {
  const signal = options.signal ?? new AbortController().signal
  signal.throwIfAborted()
  const collected = await collectTypeScriptSurfaceInput(
    reader,
    typeScriptSurfaceLimits(options),
    signal,
  )
  signal.throwIfAborted()
  if (!collected.input)
    return emptyResult(collected.comparisonID, collected.base, collected.head, collected.gaps)
  return compareTypeScriptSurface(
    collected.input,
    { base: collected.base, head: collected.head },
    collected.gaps,
    signal,
  )
}
