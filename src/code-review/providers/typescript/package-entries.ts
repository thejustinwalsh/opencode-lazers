import type {
  ParsedTypeScriptEntry,
  TypeScriptSurfaceGap,
  TypeScriptSurfaceInput,
  TypeScriptSurfacePin,
  TypeScriptSurfaceSide,
  TypeScriptSurfaceSideInput,
} from "./types.ts"

export interface ParsedTypeScriptPackage {
  name: string
  root: string
  manifestPath: string
  entries: Map<string, ParsedTypeScriptEntry>
}

export interface TypeScriptPackageSide {
  inventoryComplete: boolean
  manifestCatalogComplete: boolean
  packages: Map<string, ParsedTypeScriptPackage>
  packagesByName: Map<string, ParsedTypeScriptPackage>
  gaps: TypeScriptSurfaceGap[]
}

type TargetInventory = { paths: ReadonlySet<string>; complete: boolean }

function dirname(path: string): string {
  const separator = path.lastIndexOf("/")
  return separator < 0 ? "" : path.slice(0, separator)
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function candidateTargets(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(candidateTargets)
  if (!object(value)) return []
  const preferred = ["types", "import", "default", "node", "require", "browser"]
  const keys = [
    ...preferred.filter((key) => key in value),
    ...Object.keys(value).filter((key) => !preferred.includes(key)),
  ]
  for (const key of keys) {
    const found = candidateTargets(value[key])
    if (found.length > 0) return found
  }
  return []
}

function joinPackagePath(root: string, target: string): string | undefined {
  if (!target.startsWith("./") || target.startsWith("../")) return undefined
  if (target.slice(2).split("/").includes("..")) return undefined
  const parts: string[] = []
  for (const part of `${root}/${target.slice(2)}`.split("/")) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (parts.length === 0) return undefined
      parts.pop()
    } else parts.push(part)
  }
  return parts.join("/")
}

function resolvedTarget(
  root: string,
  target: string,
  inventory: TargetInventory,
): string | undefined {
  const path = joinPackagePath(root, target)
  if (!path) return undefined
  if (inventory.paths.has(path)) return path
  if (!inventory.complete) return undefined
  if (path.slice(path.lastIndexOf("/") + 1).includes(".")) return undefined
  for (const extension of [
    ".ts",
    ".tsx",
    ".d.ts",
    ".js",
    ".jsx",
    "/index.ts",
    "/index.tsx",
    "/index.d.ts",
    "/index.js",
  ]) {
    const candidate = `${path}${extension}`
    if (inventory.paths.has(candidate)) return candidate
  }
  return undefined
}

function rangeAt(text: string, offset: number): TypeScriptSurfacePin["range"] {
  const before = text.slice(0, offset)
  const startLine = before.split("\n").length
  const startLineOffset = before.lastIndexOf("\n") + 1
  const startCol = offset - startLineOffset
  const tokenLength =
    text.slice(offset).match(/^"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/)?.[0].length ?? 1
  const after = text.slice(0, offset + tokenLength)
  const endLineOffset = after.lastIndexOf("\n") + 1
  return {
    startLine,
    endLine: after.split("\n").length,
    startCol,
    endCol: offset + tokenLength - endLineOffset,
  }
}

// The manifest has already been validated by JSON.parse. Ignore string contents
// and index only root keys and direct children of the root exports object.
function manifestKeyOffsets(text: string) {
  const root = new Map<string, number>()
  const subpaths = new Map<string, number>()
  let depth = 0
  let inExports = false
  for (const token of text.matchAll(/("(?:\\.|[^"\\])*")(?:\s*(:))?|[[\]{}]/g)) {
    const [lexeme, quoted, colon] = token
    if (quoted) {
      if (!colon) continue
      const key: string = JSON.parse(quoted)
      if (depth === 1) {
        root.set(key, token.index)
        if (key === "exports") {
          subpaths.clear()
          inExports = /^\s*\{/.test(text.slice(token.index + lexeme.length))
        }
      }
      if (depth === 2 && inExports) subpaths.set(key, token.index)
    } else if (lexeme === "{" || lexeme === "[") depth++
    else if (--depth === 1) inExports = false
  }
  return { root, subpaths }
}

function pinFor(
  input: TypeScriptSurfaceInput,
  side: TypeScriptSurfaceSide,
  manifestPath: string,
  text: string,
  offset: number | undefined,
): TypeScriptSurfacePin {
  return {
    comparisonID: input.comparison.comparisonID,
    side,
    revision: side === "base" ? input.comparison.baseRevision : input.comparison.headRevision,
    path: manifestPath,
    ...(offset === undefined ? {} : { range: rangeAt(text, offset) }),
  }
}

function exportsMap(value: unknown): Map<string, unknown> | undefined {
  if (typeof value === "string" || Array.isArray(value)) return new Map([[".", value]])
  if (!object(value)) return undefined
  const keys = Object.keys(value)
  if (keys.some((key) => key.startsWith("."))) {
    if (!keys.every((key) => key.startsWith("."))) return undefined
    return new Map(keys.map((key) => [key, value[key]]))
  }
  return new Map([[".", value]])
}

function parseManifestObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    return object(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function declaredExports(
  manifest: Record<string, unknown>,
): Map<string, unknown> | null | undefined {
  if (!Object.hasOwn(manifest, "exports")) return undefined
  if (manifest.exports === null) return new Map()
  return exportsMap(manifest.exports) ?? null
}

function fallbackTargets(manifest: Record<string, unknown>): Map<string, unknown> {
  const target =
    manifest.types ?? manifest.typings ?? manifest.source ?? manifest.module ?? manifest.main
  return new Map([[".", target]])
}

function fallbackPinKey(manifest: Record<string, unknown>): string {
  return (
    ["types", "typings", "source", "module", "main"].find(
      (key) => typeof manifest[key] === "string",
    ) ?? "exports"
  )
}

function manifestTargets(
  manifest: Record<string, unknown>,
): { candidates: Map<string, unknown>; pinKey: string } | undefined {
  const exported = declaredExports(manifest)
  if (exported === null) return undefined
  return {
    candidates: exported ?? fallbackTargets(manifest),
    pinKey: exported === undefined ? fallbackPinKey(manifest) : "exports",
  }
}

function addManifestEntry(
  entries: Map<string, ParsedTypeScriptEntry>,
  input: TypeScriptSurfaceInput,
  side: TypeScriptSurfaceSide,
  manifestPath: string,
  text: string,
  packageName: string,
  root: string,
  sources: TargetInventory,
  pinOffset: number | undefined,
  subpath: string,
  value: unknown,
): void {
  if (value === null) return
  const pin = pinFor(input, side, manifestPath, text, pinOffset)
  // Patterns require precedence and target substitution. Keep the literal key as
  // a coverage gap rather than guessing concrete subpaths from the inventory.
  const candidates = subpath.includes("*") ? [] : candidateTargets(value)
  const targetPath = (sources.complete ? candidates : candidates.slice(0, 1))
    .map((target) => resolvedTarget(root, target, sources))
    .find((target) => target !== undefined)
  entries.set(subpath, { packageName, manifestPath, subpath, targetPath, pin })
}

function buildManifestEntries(
  input: TypeScriptSurfaceInput,
  side: TypeScriptSurfaceSide,
  sources: TargetInventory,
  manifestPath: string,
  text: string,
  packageName: string,
  root: string,
  candidates: Map<string, unknown>,
  manifestPinKey: string,
): Map<string, ParsedTypeScriptEntry> {
  const entries = new Map<string, ParsedTypeScriptEntry>()
  const offsets = manifestKeyOffsets(text)
  for (const [subpath, value] of candidates)
    addManifestEntry(
      entries,
      input,
      side,
      manifestPath,
      text,
      packageName,
      root,
      sources,
      offsets.subpaths.get(subpath) ?? offsets.root.get(manifestPinKey),
      subpath,
      value,
    )
  return entries
}

function parseManifest(
  input: TypeScriptSurfaceInput,
  side: TypeScriptSurfaceSide,
  sources: TargetInventory,
  manifestPath: string,
  text: string,
): ParsedTypeScriptPackage | undefined {
  const manifest = parseManifestObject(text)
  if (!manifest || typeof manifest.name !== "string" || manifest.name.length === 0) return undefined
  const targetConfig = manifestTargets(manifest)
  if (!targetConfig) return undefined

  const root = dirname(manifestPath)
  const entries = buildManifestEntries(
    input,
    side,
    sources,
    manifestPath,
    text,
    manifest.name,
    root,
    targetConfig.candidates,
    targetConfig.pinKey,
  )
  return { name: manifest.name, root, manifestPath, entries }
}

function isManifestFile(file: TypeScriptSurfaceSideInput["files"][number]): boolean {
  return (
    file.kind === "package" || file.path === "package.json" || file.path.endsWith("/package.json")
  )
}

function reportEntryGaps(
  parsed: ParsedTypeScriptPackage,
  side: TypeScriptSurfaceSide,
  gaps: TypeScriptSurfaceGap[],
): void {
  for (const entry of parsed.entries.values()) {
    if (!entry.targetPath)
      gaps.push({
        code: "entry-unresolved",
        side,
        path: parsed.manifestPath,
        entry: entry.subpath,
      })
  }
}

function registerPackage(
  parsed: ParsedTypeScriptPackage,
  side: TypeScriptSurfaceSide,
  packages: Map<string, ParsedTypeScriptPackage>,
  duplicateNames: Set<string>,
  gaps: TypeScriptSurfaceGap[],
): void {
  if (duplicateNames.has(parsed.name)) {
    gaps.push({ code: "manifest-invalid", side, path: parsed.manifestPath })
    return
  }
  const sameName = [...packages.values()].find((pkg) => pkg.name === parsed.name)
  if (sameName) {
    packages.delete(sameName.root)
    duplicateNames.add(parsed.name)
    gaps.push({ code: "manifest-invalid", side, path: sameName.manifestPath })
    gaps.push({ code: "manifest-invalid", side, path: parsed.manifestPath })
    return
  }
  if (packages.has(parsed.root)) {
    gaps.push({ code: "manifest-invalid", side, path: parsed.manifestPath })
    return
  }
  packages.set(parsed.root, parsed)
  reportEntryGaps(parsed, side, gaps)
}

export function readTypeScriptPackageSide(
  input: TypeScriptSurfaceInput,
  side: TypeScriptSurfaceSide,
): TypeScriptPackageSide {
  const sideInput = input[side]
  // A captured but unreadable path is still the chosen target. Do not fall
  // through to another entry and mistake its declarations for the original.
  const sources: TargetInventory = {
    paths: new Set(
      [...sideInput.files, ...sideInput.omittedFiles]
        .filter((file) => file.kind === "source")
        .map((file) => file.path),
    ),
    complete: sideInput.inventoryComplete,
  }
  const packages = new Map<string, ParsedTypeScriptPackage>()
  const gaps: TypeScriptSurfaceGap[] = []
  const duplicateNames = new Set<string>()
  for (const file of sideInput.files) {
    if (!isManifestFile(file)) continue
    const parsed = parseManifest(input, side, sources, file.path, file.text)
    if (!parsed) {
      gaps.push({ code: "manifest-invalid", side, path: file.path })
      continue
    }
    registerPackage(parsed, side, packages, duplicateNames, gaps)
  }
  for (const missing of sideInput.omittedFiles) {
    if (missing.kind === "package")
      gaps.push({ code: "input-unavailable", side, path: missing.path })
  }
  if (packages.size === 0 && sideInput.files.every((file) => file.kind !== "package"))
    gaps.push({ code: "entry-unresolved", side })
  return {
    inventoryComplete: sideInput.inventoryComplete,
    manifestCatalogComplete:
      sideInput.inventoryComplete &&
      !gaps.some(({ code }) => code === "manifest-invalid" || code === "input-unavailable"),
    packages,
    packagesByName: new Map([...packages.values()].map((pkg) => [pkg.name, pkg])),
    gaps,
  }
}

export function typeScriptPackageEntries(side: TypeScriptPackageSide): ParsedTypeScriptEntry[] {
  return [...side.packages.values()].flatMap((pkg) => [...pkg.entries.values()])
}

export function entryKey(entry: ParsedTypeScriptEntry): string {
  return `${entry.packageName}\0${entry.subpath}`
}

export function packageEntryPin(entry: ParsedTypeScriptEntry): TypeScriptSurfacePin {
  return entry.pin
}
