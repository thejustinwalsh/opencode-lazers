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
  side: TypeScriptSurfaceSide
  revision: string
  packages: Map<string, ParsedTypeScriptPackage>
  gaps: TypeScriptSurfaceGap[]
}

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
  availableFiles: ReadonlySet<string>,
): string | undefined {
  const path = joinPackagePath(root, target)
  if (!path) return undefined
  if (availableFiles.has(path)) return path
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
    if (availableFiles.has(candidate)) return candidate
  }
  return undefined
}

function rangeAt(text: string, offset: number): TypeScriptSurfacePin["range"] {
  const before = text.slice(0, offset)
  const startLine = before.split("\n").length
  const startLineOffset = before.lastIndexOf("\n") + 1
  const startCol = new TextEncoder().encode(text.slice(startLineOffset, offset)).byteLength
  const tokenLength =
    text.slice(offset).match(/^"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/)?.[0].length ?? 1
  const after = text.slice(0, offset + tokenLength)
  const endLineOffset = after.lastIndexOf("\n") + 1
  return {
    startLine,
    endLine: after.split("\n").length,
    startCol,
    endCol: new TextEncoder().encode(text.slice(endLineOffset, offset + tokenLength)).byteLength,
  }
}

function manifestKeyOffset(text: string, key: string): number {
  const token = JSON.stringify(key)
  let offset = text.indexOf(token)
  while (offset >= 0) {
    const following = text.slice(offset + token.length).trimStart()
    if (following.startsWith(":")) return offset
    offset = text.indexOf(token, offset + token.length)
  }
  return -1
}

function pinFor(
  input: TypeScriptSurfaceInput,
  side: TypeScriptSurfaceSide,
  manifestPath: string,
  text: string,
  key: string,
): TypeScriptSurfacePin {
  const offset = manifestKeyOffset(text, key)
  return {
    comparisonID: input.comparison.comparisonID,
    side,
    revision: side === "base" ? input.comparison.baseRevision : input.comparison.headRevision,
    path: manifestPath,
    ...(offset < 0 ? {} : { range: rangeAt(text, offset) }),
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

function expandPattern(
  subpath: string,
  targets: readonly string[],
  root: string,
  files: ReadonlySet<string>,
): Array<{ subpath: string; targetPath: string }> {
  const target = targets.find((candidate) => candidate.includes("*"))
  if (!target || !subpath.includes("*")) return []
  const targetStar = target.indexOf("*")
  const joinedPrefix = joinPackagePath(root, target.slice(0, targetStar))
  if (joinedPrefix === undefined) return []
  const prefix = joinedPrefix.length > 0 ? `${joinedPrefix}/` : ""
  const suffix = target.slice(targetStar + 1)
  const subpathStar = subpath.indexOf("*")
  const subpathPrefix = subpath.slice(0, subpathStar)
  const subpathSuffix = subpath.slice(subpathStar + 1)
  const matches: Array<{ subpath: string; targetPath: string }> = []
  for (const path of files) {
    if (!path.startsWith(prefix) || !path.endsWith(suffix)) continue
    const wildcard = path.slice(prefix.length, path.length - suffix.length)
    if (wildcard.length === 0) continue
    matches.push({
      subpath: `${subpathPrefix}${wildcard}${subpathSuffix}`,
      targetPath: path,
    })
  }
  return matches
}

function addManifestEntry(
  entries: Map<string, ParsedTypeScriptEntry>,
  input: TypeScriptSurfaceInput,
  side: TypeScriptSurfaceSide,
  manifestPath: string,
  text: string,
  packageName: string,
  root: string,
  sourceFiles: ReadonlySet<string>,
  manifestPinKey: string,
  subpath: string,
  value: unknown,
): void {
  const targets = candidateTargets(value)
  const pinKey = subpath === "." ? manifestPinKey : subpath
  const pin = pinFor(input, side, manifestPath, text, pinKey)
  const wildcard = expandPattern(subpath, targets, root, sourceFiles)
  if (wildcard.length > 0) {
    for (const match of wildcard)
      entries.set(match.subpath, {
        packageName,
        manifestPath,
        subpath: match.subpath,
        targetPath: match.targetPath,
        pin,
      })
    return
  }
  const targetPath = targets
    .map((target) => resolvedTarget(root, target, sourceFiles))
    .find((target) => target !== undefined)
  entries.set(subpath, { packageName, manifestPath, subpath, targetPath, pin })
}

function buildManifestEntries(
  input: TypeScriptSurfaceInput,
  side: TypeScriptSurfaceSide,
  sideInput: TypeScriptSurfaceSideInput,
  manifestPath: string,
  text: string,
  packageName: string,
  root: string,
  candidates: Map<string, unknown>,
  manifestPinKey: string,
): Map<string, ParsedTypeScriptEntry> {
  const sourceFiles = new Set(
    sideInput.files.filter((file) => file.kind === "source").map((file) => file.path),
  )
  const entries = new Map<string, ParsedTypeScriptEntry>()
  for (const [subpath, value] of candidates)
    addManifestEntry(
      entries,
      input,
      side,
      manifestPath,
      text,
      packageName,
      root,
      sourceFiles,
      manifestPinKey,
      subpath,
      value,
    )
  return entries
}

function parseManifest(
  input: TypeScriptSurfaceInput,
  side: TypeScriptSurfaceSide,
  sideInput: TypeScriptSurfaceSideInput,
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
    sideInput,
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
  if (parsed.entries.size === 0)
    gaps.push({ code: "entry-unresolved", side, path: parsed.manifestPath, entry: "." })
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
  const packages = new Map<string, ParsedTypeScriptPackage>()
  const gaps: TypeScriptSurfaceGap[] = []
  const duplicateNames = new Set<string>()
  for (const file of sideInput.files) {
    if (!isManifestFile(file)) continue
    const parsed = parseManifest(input, side, sideInput, file.path, file.text)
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
  return { side, revision: sideInput.revision, packages, gaps }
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
