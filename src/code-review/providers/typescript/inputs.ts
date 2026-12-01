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
    (value.omittedFiles === undefined ||
      (Number.isSafeInteger(value.omittedFiles) && Number(value.omittedFiles) >= 0)) &&
    Array.isArray(value.files) &&
    value.files.every(
      (file) =>
        record(file) &&
        typeof file.path === "string" &&
        (file.kind === "source" || file.kind === "package"),
    )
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

export async function collectTypeScriptSurfaceInput(
  reader: TypeScriptSurfaceReader,
  limits: TypeScriptSurfaceLimits,
  signal: AbortSignal,
): Promise<CollectedTypeScriptSurfaceInput> {
  let comparison: unknown
  try {
    comparison = await reader.readComparison(signal)
  } catch (error) {
    if (signal.aborted) throw error
    return {
      comparisonID: "unavailable",
      base: initialCoverage(),
      head: initialCoverage(),
      gaps: [{ code: "comparison-unavailable" }],
    }
  }
  if (!comparison) {
    return {
      comparisonID: "unavailable",
      base: initialCoverage(),
      head: initialCoverage(),
      gaps: [{ code: "comparison-unavailable" }],
    }
  }
  if (!validComparison(comparison)) {
    return {
      comparisonID: "invalid",
      base: initialCoverage(),
      head: initialCoverage(),
      gaps: [{ code: "input-mismatch" }],
    }
  }

  const inventories = await Promise.all(
    (["base", "head"] as const).map(async (side) => {
      try {
        return await reader.readInventory(comparison.comparisonID, side, signal)
      } catch (error) {
        if (signal.aborted) throw error
        return undefined
      }
    }),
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
    const expectedRevision = side === "base" ? comparison.baseRevision : comparison.headRevision
    let complete =
      inventory.comparisonID === comparison.comparisonID &&
      inventory.side === side &&
      inventory.revision === expectedRevision &&
      inventory.complete &&
      (inventory.omittedFiles ?? 0) === 0
    if (
      inventory.comparisonID !== comparison.comparisonID ||
      inventory.side !== side ||
      inventory.revision !== expectedRevision
    )
      gaps.push({ code: "input-mismatch", side })
    if (!inventory.complete) gaps.push({ code: "inventory-incomplete", side })
    if ((inventory.omittedFiles ?? 0) > 0) {
      gaps.push({ code: "inventory-incomplete", side })
      complete = false
    }

    const relevant = inventory.files.filter(
      (file) =>
        file.kind === "package" ||
        file.path === "package.json" ||
        file.path.endsWith("/package.json") ||
        (file.kind === "source" && sourcePath(file.path)),
    )
    if (relevant.length > limits.maxFilesPerSide) {
      gaps.push({ code: "input-limit", side })
      complete = false
    }
    const chosen = relevant.slice(0, limits.maxFilesPerSide)
    const seen = new Set<string>()
    const files: TypeScriptSurfaceInputFile[] = []
    const omittedFiles: (typeof inventory.files)[number][] = []
    for (const item of chosen) {
      signal.throwIfAborted()
      if (!safePath(item.path) || seen.has(item.path)) {
        gaps.push({ code: "input-mismatch", side, path: item.path })
        complete = false
        omittedFiles.push(item)
        continue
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
      ) {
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
    coverage.set(side, {
      inventoryFiles: inventory.files.length,
      suppliedFiles: files.length,
      complete,
      parsedEntries: 0,
    })
    sides.push({
      side,
      revision: inventory.revision,
      files,
      complete,
      inventoryFiles: inventory.files.length,
      omittedFiles,
    })
  }

  const base = sides.find((side) => side.side === "base")
  const head = sides.find((side) => side.side === "head")
  if (!base || !head) {
    return {
      comparisonID: comparison.comparisonID,
      base: coverage.get("base") ?? initialCoverage(inventories[0]),
      head: coverage.get("head") ?? initialCoverage(inventories[1]),
      gaps,
    }
  }
  return {
    comparisonID: comparison.comparisonID,
    base: coverage.get("base") ?? initialCoverage(inventories[0]),
    head: coverage.get("head") ?? initialCoverage(inventories[1]),
    gaps,
    input: { comparison, base, head },
  }
}
