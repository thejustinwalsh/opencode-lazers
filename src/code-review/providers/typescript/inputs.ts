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

function validInventoryFile(value: unknown): boolean {
  return (
    record(value) &&
    typeof value.path === "string" &&
    (value.kind === "source" || value.kind === "package")
  )
}

function validOmittedFiles(value: unknown): boolean {
  return value === undefined || (Number.isSafeInteger(value) && Number(value) >= 0)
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

type CollectedSide = {
  input?: TypeScriptSurfaceInput["base"]
  coverage: TypeScriptSurfaceSideCoverage
  gaps: TypeScriptSurfaceGap[]
  totalBytes: number
}

type ComparisonRead =
  { comparison: TypeScriptSurfaceComparison } | { failure: CollectedTypeScriptSurfaceInput }

function unavailableInput(
  comparisonID: string,
  code: TypeScriptSurfaceGap["code"],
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
): Promise<ComparisonRead> {
  let comparison: unknown
  try {
    comparison = await reader.readComparison(signal)
  } catch (error) {
    if (signal.aborted) throw error
    return { failure: unavailableInput("unavailable", "comparison-unavailable") }
  }
  if (!comparison) return { failure: unavailableInput("unavailable", "comparison-unavailable") }
  if (!validComparison(comparison))
    return { failure: unavailableInput("invalid", "input-mismatch") }
  return { comparison }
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

async function readInventories(
  reader: TypeScriptSurfaceReader,
  comparison: TypeScriptSurfaceComparison,
  signal: AbortSignal,
): Promise<[unknown, unknown]> {
  return Promise.all([
    readInventory(reader, comparison, "base", signal),
    readInventory(reader, comparison, "head", signal),
  ])
}

function inventoryIsComplete(
  inventory: TypeScriptSurfaceInventory,
  side: TypeScriptSurfaceSide,
  gaps: TypeScriptSurfaceGap[],
): boolean {
  const omittedFiles = inventory.omittedFiles ?? 0
  if (!inventory.complete) gaps.push({ code: "inventory-incomplete", side })
  if (omittedFiles > 0) gaps.push({ code: "inventory-incomplete", side })
  return inventory.complete && omittedFiles === 0
}

/* Keep the identity gap before completeness gaps, matching captured-input order. */
function inventoryMismatch(
  inventory: TypeScriptSurfaceInventory,
  comparison: TypeScriptSurfaceComparison,
  side: TypeScriptSurfaceSide,
): boolean {
  const expectedRevision = side === "base" ? comparison.baseRevision : comparison.headRevision
  return (
    inventory.comparisonID !== comparison.comparisonID ||
    inventory.side !== side ||
    inventory.revision !== expectedRevision
  )
}

function inventoryState(
  inventory: TypeScriptSurfaceInventory,
  comparison: TypeScriptSurfaceComparison,
  side: TypeScriptSurfaceSide,
): { complete: boolean; gaps: TypeScriptSurfaceGap[] } {
  const gaps: TypeScriptSurfaceGap[] = []
  const matches = !inventoryMismatch(inventory, comparison, side)
  if (!matches) gaps.push({ code: "input-mismatch", side })
  const complete = inventoryIsComplete(inventory, side, gaps)
  return { complete: matches && complete, gaps }
}

function relevantFiles(
  inventory: TypeScriptSurfaceInventory,
  side: TypeScriptSurfaceSide,
  limits: TypeScriptSurfaceLimits,
): { files: TypeScriptSurfaceInventory["files"]; complete: boolean; gaps: TypeScriptSurfaceGap[] } {
  const relevant = inventory.files.filter(
    (file) =>
      file.kind === "package" ||
      file.path === "package.json" ||
      file.path.endsWith("/package.json") ||
      (file.kind === "source" && sourcePath(file.path)),
  )
  const exceeded = relevant.length > limits.maxFilesPerSide
  return {
    files: relevant.slice(0, limits.maxFilesPerSide),
    complete: !exceeded,
    gaps: exceeded ? [{ code: "input-limit", side }] : [],
  }
}

async function readCapturedText(
  reader: TypeScriptSurfaceReader,
  comparison: TypeScriptSurfaceComparison,
  side: TypeScriptSurfaceSide,
  path: string,
  signal: AbortSignal,
): Promise<unknown> {
  try {
    return await reader.readText(comparison.comparisonID, side, path, signal)
  } catch (error) {
    if (signal.aborted) throw error
    return undefined
  }
}

function capturedTextMatches(
  value: unknown,
  comparison: TypeScriptSurfaceComparison,
  inventory: TypeScriptSurfaceInventory,
  side: TypeScriptSurfaceSide,
  path: string,
): value is { text: string } {
  if (!record(value)) return false
  return (
    value.comparisonID === comparison.comparisonID &&
    value.side === side &&
    value.revision === inventory.revision &&
    value.path === path &&
    typeof value.text === "string"
  )
}

async function captureFiles(
  reader: TypeScriptSurfaceReader,
  comparison: TypeScriptSurfaceComparison,
  inventory: TypeScriptSurfaceInventory,
  side: TypeScriptSurfaceSide,
  selected: TypeScriptSurfaceInventory["files"],
  initiallyComplete: boolean,
  initialBytes: number,
  limits: TypeScriptSurfaceLimits,
  signal: AbortSignal,
): Promise<{
  files: TypeScriptSurfaceInputFile[]
  omittedFiles: TypeScriptSurfaceInventory["files"][number][]
  complete: boolean
  totalBytes: number
  gaps: TypeScriptSurfaceGap[]
}> {
  const files: TypeScriptSurfaceInputFile[] = []
  const omittedFiles: TypeScriptSurfaceInventory["files"][number][] = []
  const gaps: TypeScriptSurfaceGap[] = []
  const seen = new Set<string>()
  let complete = initiallyComplete
  let totalBytes = initialBytes

  for (const item of selected) {
    signal.throwIfAborted()
    if (!safePath(item.path) || seen.has(item.path)) {
      gaps.push({ code: "input-mismatch", side, path: item.path })
      complete = false
      omittedFiles.push(item)
      continue
    }
    seen.add(item.path)
    const captured = await readCapturedText(reader, comparison, side, item.path, signal)
    if (!capturedTextMatches(captured, comparison, inventory, side, item.path)) {
      gaps.push({
        code: captured ? "input-mismatch" : "input-unavailable",
        side,
        path: item.path,
      })
      complete = false
      omittedFiles.push(item)
      continue
    }
    const bytes = new TextEncoder().encode(captured.text).byteLength
    if (bytes > limits.maxFileBytes || totalBytes + bytes > limits.maxTotalBytes) {
      gaps.push({ code: "input-limit", side, path: item.path })
      complete = false
      omittedFiles.push(item)
      continue
    }
    totalBytes += bytes
    files.push({ ...item, text: captured.text })
  }
  return { files, omittedFiles, complete, totalBytes, gaps }
}

function unavailableSide(
  side: TypeScriptSurfaceSide,
  code: "input-unavailable" | "input-mismatch",
): CollectedSide {
  return {
    coverage: initialCoverage(),
    gaps: [{ code, side }],
    totalBytes: 0,
  }
}

async function collectSide(
  reader: TypeScriptSurfaceReader,
  comparison: TypeScriptSurfaceComparison,
  side: TypeScriptSurfaceSide,
  rawInventory: unknown,
  initialBytes: number,
  limits: TypeScriptSurfaceLimits,
  signal: AbortSignal,
): Promise<CollectedSide> {
  if (!rawInventory) return unavailableSide(side, "input-unavailable")
  if (!validInventory(rawInventory)) return unavailableSide(side, "input-mismatch")

  const state = inventoryState(rawInventory, comparison, side)
  const relevant = relevantFiles(rawInventory, side, limits)
  const captured = await captureFiles(
    reader,
    comparison,
    rawInventory,
    side,
    relevant.files,
    state.complete && relevant.complete,
    initialBytes,
    limits,
    signal,
  )
  const gaps = [...state.gaps, ...relevant.gaps, ...captured.gaps]
  return {
    input: {
      side,
      revision: rawInventory.revision,
      files: captured.files,
      complete: captured.complete,
      inventoryFiles: rawInventory.files.length,
      omittedFiles: captured.omittedFiles,
    },
    coverage: {
      inventoryFiles: rawInventory.files.length,
      suppliedFiles: captured.files.length,
      complete: captured.complete,
      parsedEntries: 0,
    },
    gaps,
    totalBytes: captured.totalBytes,
  }
}

export async function collectTypeScriptSurfaceInput(
  reader: TypeScriptSurfaceReader,
  limits: TypeScriptSurfaceLimits,
  signal: AbortSignal,
): Promise<CollectedTypeScriptSurfaceInput> {
  const read = await readComparison(reader, signal)
  if ("failure" in read) return read.failure

  const inventories = await readInventories(reader, read.comparison, signal)
  const base = await collectSide(reader, read.comparison, "base", inventories[0], 0, limits, signal)
  const head = await collectSide(
    reader,
    read.comparison,
    "head",
    inventories[1],
    base.totalBytes,
    limits,
    signal,
  )
  const gaps = [...base.gaps, ...head.gaps]
  const collected: CollectedTypeScriptSurfaceInput = {
    comparisonID: read.comparison.comparisonID,
    base: base.coverage,
    head: head.coverage,
    gaps,
  }
  if (base.input && head.input)
    collected.input = { comparison: read.comparison, base: base.input, head: head.input }
  return collected
}
