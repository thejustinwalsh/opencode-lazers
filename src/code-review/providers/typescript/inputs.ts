import type {
  TypeScriptSurfaceComparison,
  TypeScriptSurfaceGap,
  TypeScriptSurfaceInput,
  TypeScriptSurfaceInputFile,
  TypeScriptSurfaceInventory,
  TypeScriptSurfaceLimits,
  TypeScriptSurfaceReader,
  TypeScriptSurfaceSide,
  TypeScriptSurfaceSideCoverage,
} from "./types.ts"

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"])

function safePath(path: string): boolean {
  return (
    path.length > 0 &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  )
}

function sourcePath(path: string): boolean {
  const dot = path.lastIndexOf(".")
  return dot >= 0 && SOURCE_EXTENSIONS.has(path.slice(dot).toLowerCase())
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validComparison(value: unknown): value is TypeScriptSurfaceComparison {
  if (!record(value)) return false
  return (
    typeof value.comparisonID === "string" &&
    value.comparisonID.length > 0 &&
    typeof value.baseRevision === "string" &&
    value.baseRevision.length > 0 &&
    typeof value.headRevision === "string" &&
    value.headRevision.length > 0
  )
}

function validInventory(value: unknown): value is TypeScriptSurfaceInventory {
  return (
    record(value) &&
    typeof value.comparisonID === "string" &&
    (value.side === "base" || value.side === "head") &&
    typeof value.revision === "string" &&
    typeof value.complete === "boolean" &&
    validOmittedFiles(value.omittedFiles) &&
    Array.isArray(value.files) &&
    value.files.every(validInventoryFile)
  )
}

function validOmittedFiles(value: unknown): boolean {
  return (
    value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
  )
}

function validInventoryFile(value: unknown): boolean {
  return (
    record(value) &&
    typeof value.path === "string" &&
    (value.kind === "source" || value.kind === "package" || value.kind === "config")
  )
}

function initialCoverage(inventory?: TypeScriptSurfaceInventory): TypeScriptSurfaceSideCoverage {
  return {
    inventoryFiles: inventory?.files.length ?? 0,
    suppliedFiles: 0,
    complete: false,
    parsedEntries: 0,
  }
}

export interface CollectedTypeScriptSurfaceInput {
  input?: TypeScriptSurfaceInput
  comparisonID: string
  base: TypeScriptSurfaceSideCoverage
  head: TypeScriptSurfaceSideCoverage
  gaps: TypeScriptSurfaceGap[]
}

function unavailableInput(
  comparisonID: string,
  code: "comparison-unavailable" | "input-mismatch",
): CollectedTypeScriptSurfaceInput {
  return {
    comparisonID,
    base: initialCoverage(),
    head: initialCoverage(),
    gaps: [{ code }],
  }
}

async function readComparison(
  reader: TypeScriptSurfaceReader,
  signal: AbortSignal,
): Promise<TypeScriptSurfaceComparison | CollectedTypeScriptSurfaceInput> {
  let comparison: unknown
  try {
    comparison = await reader.readComparison(signal)
  } catch (error) {
    if (signal.aborted) throw error
    return unavailableInput("unavailable", "comparison-unavailable")
  }
  if (!comparison) return unavailableInput("unavailable", "comparison-unavailable")
  if (!validComparison(comparison)) return unavailableInput("invalid", "input-mismatch")
  return comparison
}

async function readInventory(
  reader: TypeScriptSurfaceReader,
  comparison: TypeScriptSurfaceComparison,
  side: TypeScriptSurfaceSide,
  signal: AbortSignal,
): Promise<unknown> {
  try {
    return await reader.readInventory(comparison.comparisonID, side, signal)
  } catch (error) {
    if (signal.aborted) throw error
    return undefined
  }
}

function relevantFiles(inventory: TypeScriptSurfaceInventory): TypeScriptSurfaceInventory["files"] {
  return inventory.files.filter(
    (file) =>
      file.kind === "package" ||
      file.kind === "config" ||
      file.path === "package.json" ||
      file.path.endsWith("/package.json") ||
      (file.kind === "source" && sourcePath(file.path)),
  )
}

interface CapturedFileResult {
  file?: TypeScriptSurfaceInputFile
  omitted?: TypeScriptSurfaceInventory["files"][number]
  gap?: TypeScriptSurfaceGap
  bytes: number
}

function inventoryComplete(
  inventory: TypeScriptSurfaceInventory,
  comparison: TypeScriptSurfaceComparison,
  side: TypeScriptSurfaceSide,
  gaps: TypeScriptSurfaceGap[],
): boolean {
  const matches =
    inventory.comparisonID === comparison.comparisonID &&
    inventory.side === side &&
    inventory.revision === (side === "base" ? comparison.baseRevision : comparison.headRevision)
  const omitted = (inventory.omittedFiles ?? 0) > 0
  if (!matches) gaps.push({ code: "input-mismatch", side })
  if (!inventory.complete || omitted) gaps.push({ code: "inventory-incomplete", side })
  return matches && inventory.complete && !omitted
}

async function readCapturedFile(
  reader: TypeScriptSurfaceReader,
  comparison: TypeScriptSurfaceComparison,
  inventory: TypeScriptSurfaceInventory,
  side: TypeScriptSurfaceSide,
  item: TypeScriptSurfaceInventory["files"][number],
  seen: Set<string>,
  totalBytes: number,
  limits: TypeScriptSurfaceLimits,
  signal: AbortSignal,
): Promise<CapturedFileResult> {
  signal.throwIfAborted()
  if (!safePath(item.path) || seen.has(item.path))
    return {
      omitted: item,
      gap: { code: "input-mismatch", side, path: item.path },
      bytes: totalBytes,
    }
  seen.add(item.path)
  let captured
  try {
    captured = await reader.readText(comparison.comparisonID, side, item.path, signal)
  } catch (error) {
    if (signal.aborted) throw error
    captured = undefined
  }
  if (
    !captured ||
    captured.comparisonID !== comparison.comparisonID ||
    captured.side !== side ||
    captured.revision !== inventory.revision ||
    captured.path !== item.path ||
    typeof captured.text !== "string"
  )
    return {
      omitted: item,
      gap: {
        code: captured ? "input-mismatch" : "input-unavailable",
        side,
        path: item.path,
      },
      bytes: totalBytes,
    }
  const bytes = new TextEncoder().encode(captured.text).byteLength
  if (bytes > limits.maxFileBytes || totalBytes + bytes > limits.maxTotalBytes)
    return {
      omitted: item,
      gap: { code: "input-limit", side, path: item.path },
      bytes: totalBytes,
    }
  return { file: { ...item, text: captured.text }, bytes: totalBytes + bytes }
}

interface CapturedSideFiles {
  files: TypeScriptSurfaceInputFile[]
  omittedFiles: TypeScriptSurfaceInput["base"]["omittedFiles"][number][]
  complete: boolean
  totalBytes: number
}

async function captureSideFiles(
  reader: TypeScriptSurfaceReader,
  comparison: TypeScriptSurfaceComparison,
  inventory: TypeScriptSurfaceInventory,
  side: TypeScriptSurfaceSide,
  limits: TypeScriptSurfaceLimits,
  gaps: TypeScriptSurfaceGap[],
  totalBytes: number,
  signal: AbortSignal,
  initialComplete: boolean,
): Promise<CapturedSideFiles> {
  const relevant = relevantFiles(inventory)
  let complete = initialComplete
  if (relevant.length > limits.maxFilesPerSide) {
    gaps.push({ code: "input-limit", side })
    complete = false
  }
  const result: CapturedSideFiles = {
    files: [],
    omittedFiles: [],
    complete,
    totalBytes,
  }
  const seen = new Set<string>()
  for (const item of relevant.slice(0, limits.maxFilesPerSide)) {
    const captured = await readCapturedFile(
      reader,
      comparison,
      inventory,
      side,
      item,
      seen,
      result.totalBytes,
      limits,
      signal,
    )
    result.totalBytes = captured.bytes
    if (captured.gap) {
      gaps.push(captured.gap)
      result.complete = false
    }
    if (captured.omitted) result.omittedFiles.push(captured.omitted)
    if (captured.file) result.files.push(captured.file)
  }
  return result
}

async function collectSideFiles(
  reader: TypeScriptSurfaceReader,
  comparison: TypeScriptSurfaceComparison,
  inventory: TypeScriptSurfaceInventory,
  side: TypeScriptSurfaceSide,
  limits: TypeScriptSurfaceLimits,
  gaps: TypeScriptSurfaceGap[],
  totalBytes: number,
  signal: AbortSignal,
): Promise<{
  sideInput: TypeScriptSurfaceInput["base"]
  coverage: TypeScriptSurfaceSideCoverage
  totalBytes: number
}> {
  const complete = inventoryComplete(inventory, comparison, side, gaps)
  const captured = await captureSideFiles(
    reader,
    comparison,
    inventory,
    side,
    limits,
    gaps,
    totalBytes,
    signal,
    complete,
  )
  return {
    sideInput: {
      side,
      revision: inventory.revision,
      files: captured.files,
      complete: captured.complete,
      inventoryFiles: inventory.files.length,
      omittedFiles: captured.omittedFiles,
    },
    coverage: {
      inventoryFiles: inventory.files.length,
      suppliedFiles: captured.files.length,
      complete: captured.complete,
      parsedEntries: 0,
    },
    totalBytes: captured.totalBytes,
  }
}

export async function collectTypeScriptSurfaceInput(
  reader: TypeScriptSurfaceReader,
  limits: TypeScriptSurfaceLimits,
  signal: AbortSignal,
): Promise<CollectedTypeScriptSurfaceInput> {
  const comparison = await readComparison(reader, signal)
  if ("gaps" in comparison) return comparison

  const inventories = await Promise.all(
    (["base", "head"] as const).map((side) => readInventory(reader, comparison, side, signal)),
  )
  const validatedInventories = inventories.map((inventory) =>
    validInventory(inventory) ? inventory : undefined,
  )
  const gaps: TypeScriptSurfaceGap[] = []
  const coverage = new Map<TypeScriptSurfaceSide, TypeScriptSurfaceSideCoverage>()
  const sides: TypeScriptSurfaceInput["base"][] = []
  let totalBytes = 0

  for (const side of ["base", "head"] as const) {
    signal.throwIfAborted()
    const inventory = inventories[side === "base" ? 0 : 1]
    if (!inventory) {
      gaps.push({ code: "input-unavailable", side })
      coverage.set(side, initialCoverage())
      continue
    }
    if (!validInventory(inventory)) {
      gaps.push({ code: "input-mismatch", side })
      coverage.set(side, initialCoverage())
      continue
    }
    const collected = await collectSideFiles(
      reader,
      comparison,
      inventory,
      side,
      limits,
      gaps,
      totalBytes,
      signal,
    )
    totalBytes = collected.totalBytes
    coverage.set(side, collected.coverage)
    sides.push(collected.sideInput)
  }

  const base = sides.find((side) => side.side === "base")
  const head = sides.find((side) => side.side === "head")
  if (!base || !head) {
    return {
      comparisonID: comparison.comparisonID,
      base: coverage.get("base") ?? initialCoverage(validatedInventories[0]),
      head: coverage.get("head") ?? initialCoverage(validatedInventories[1]),
      gaps,
    }
  }
  return {
    comparisonID: comparison.comparisonID,
    base: coverage.get("base") ?? initialCoverage(validatedInventories[0]),
    head: coverage.get("head") ?? initialCoverage(validatedInventories[1]),
    gaps,
    input: { comparison, base, head },
  }
}
