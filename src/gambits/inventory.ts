import { createHash } from "node:crypto"
import { lstat, realpath } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { deriveSourceDefinition, packageInventoryFiles, sourceFiles } from "../context/repo-map.ts"
import type { SourceDefinition } from "../context/repo-map.ts"
import { importUses } from "./source-analysis.ts"
import type { ImportUse } from "./source-analysis.ts"
import { lockResolution } from "./lock-resolution.ts"
import type { LockData } from "./lock-resolution.ts"

const MANIFEST = "package.json"
const LOCK_NAMES = [
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
] as const
const SOURCE = /\.(?:[cm]?[jt]sx?)$/i
const MAX_FILE_BYTES = 512 * 1024
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024
const MAX_SOURCE_FILES = 5_000
const MAX_SOURCE_BYTES = 32 * 1024 * 1024

export type SourceClass = "product" | "test" | "generated" | "vendor"
export type PackageUse = {
  name: string
  version: string | null
  versionStatus: "resolved" | "missing" | "ambiguous" | "unsupported" | "undeclared"
  requested: string | null
  workspace: string
  files: number
  imports: number
  apis: string[]
  locations: Array<{ path: string; line: number; sourceClass: SourceClass; apis: string[] }>
  sourceClasses: Record<SourceClass, number>
  unsupported: string[]
}
export type PackageInventory = {
  workspaceDirectory: string
  worktreeIdentity: {
    repositoryRoot: string | null
    gitCommonDirectory: string | null
  }
  sourceRevision: string | null
  sourceIdentity: "git-head" | "unavailable"
  sourceOrigin: "profile" | "stored" | "derived"
  sourceDefinition: SourceDefinition
  repositoryMap?: { hash: string; tokens: number; text: string }
  lockManager: string | null
  manifestHash: string
  lockHash: string | null
  sourceHash: string
  inventoryHash: string
  packageManager: string[]
  workspaces: Array<{ path: string; name: string | null; version: string | null }>
  packages: PackageUse[]
  representativeSources: Array<{
    path: string
    line: number
    sourceClass: SourceClass
    packageName: string
    excerpt: string
  }>
  unsupported: Array<{ path: string; reason: string }>
  coverage: {
    selectedSourceFiles: number
    scannedFiles: number
    deniedFiles: number
    oversizedFiles: number
    omittedSourceFiles: number
    scannedSourceBytes: number
    generatedFiles: number
    vendorFiles: number
    testsScanned: number
    dynamicImports: number
    unresolvedImports: number
    manifests: number
    lockfiles: number
  }
}

type InventoryReader = (
  path: string,
  signal?: AbortSignal,
  maxBytes?: number,
) => Promise<{ content: string; hash: string } | undefined>

type Manifest = {
  path: string
  root: string
  name: string | null
  version: string | null
  packageManager: string | null
  dependencies: Map<string, { requested: string; kind: string }>
  workspacePatterns: string[]
}
const digest = (text: string) => createHash("sha256").update(text).digest("hex")
const object = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
const string = (value: unknown) => (typeof value === "string" ? value : null)

function classify(path: string): SourceClass {
  const parts = path.toLowerCase().split("/")
  const file = parts.at(-1) ?? ""
  if (
    parts.some((part) =>
      ["vendor", "vendors", "third_party", "third-party", "node_modules"].includes(part),
    )
  )
    return "vendor"
  if (
    parts.some((part) => ["generated", "gen", "dist", "build", "coverage"].includes(part)) ||
    /(?:^|[._-])generated(?:[._-]|$)|\.gen\.[cm]?[jt]sx?$/.test(file)
  )
    return "generated"
  if (
    parts.some((part) => ["test", "tests", "__tests__", "fixtures", "fixture"].includes(part)) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)
  )
    return "test"
  return "product"
}

function packageName(specifier: string): string | undefined {
  if (
    !specifier ||
    specifier.startsWith("<") ||
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("#")
  )
    return undefined
  if (/^(?:node|bun|data|file|https?):/.test(specifier)) return undefined
  const parts = specifier.split("/")
  return specifier.startsWith("@")
    ? parts.length >= 2
      ? `${parts[0]}/${parts[1]}`
      : undefined
    : parts[0]
}

function unversionedModule(specifier: string) {
  if (/^(?:node|bun):/i.test(specifier))
    return "Runtime built-in module has no lockfile package version"
  if (/^(?:data|file|https?|git):/i.test(specifier))
    return "URL or local module import is not resolved as a package-manager dependency"
  return undefined
}

function readDependencies(raw: Record<string, unknown>) {
  const result = new Map<string, { requested: string; kind: string }>()
  for (const kind of [
    "peerDependencies",
    "devDependencies",
    "dependencies",
    "optionalDependencies",
  ]) {
    for (const [name, spec] of Object.entries(object(raw[kind]))) {
      if (typeof spec === "string") result.set(name, { requested: spec, kind })
    }
  }
  return result
}

function manifestPatterns(raw: Record<string, unknown>) {
  const workspace = raw.workspaces
  const list = Array.isArray(workspace) ? workspace : object(workspace).packages
  return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : []
}

function safeRelativePath(path: string) {
  if (path.startsWith("/") || path.split("/").includes("..")) return undefined
  return path
}

async function containsSymlink(root: string, path: string) {
  let cursor = root
  for (const part of path.split("/")) {
    cursor = join(cursor, part)
    try {
      if ((await lstat(cursor)).isSymbolicLink()) return false
    } catch {
      return false
    }
  }
  return true
}

async function boundedFilePath(root: string, path: string, limit: number) {
  if (!(await containsSymlink(root, path))) return undefined
  const absolute = join(root, path)
  const actual = await realpath(absolute).catch(() => undefined)
  if (!actual) return undefined
  const fromRoot = relative(root, actual)
  if (fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) return undefined
  const stat = await lstat(absolute)
  return stat.isFile() && stat.size <= limit ? absolute : undefined
}

async function readWithin(
  root: string,
  path: string,
  limit: number,
  read: InventoryReader,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const safePath = safeRelativePath(path)
  if (safePath === undefined) return undefined
  const absolute = await boundedFilePath(root, safePath, limit)
  if (!absolute) return undefined
  const permission = await read(path, signal, limit)
  if (!permission || Buffer.byteLength(permission.content) > limit) return undefined
  return permission.content
}

function lockfileOf(files: string[]) {
  return files.find((path) =>
    LOCK_NAMES.includes(path.split("/").at(-1) as (typeof LOCK_NAMES)[number]),
  )
}

function dependencyFor(manifest: Manifest | undefined, name: string) {
  const direct = manifest?.dependencies.get(name)
  if (!direct) return undefined
  if (direct.requested.startsWith("workspace:")) return direct
  if (direct.requested.startsWith("npm:")) {
    const target = direct.requested.slice(4)
    return { ...direct, requested: target.slice(target.lastIndexOf("@") + 1) || direct.requested }
  }
  return direct
}

function globsMatch(patterns: string[], path: string) {
  return patterns.some((pattern) => new Bun.Glob(pattern).match(path))
}

async function worktreeFacts(root: string) {
  try {
    const process = Bun.spawn(
      ["git", "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "HEAD"],
      {
        cwd: root,
        stdout: "pipe",
        stderr: "ignore",
      },
    )
    const [exitCode, output] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
    ])
    if (exitCode !== 0) return { repositoryRoot: null, gitCommonDirectory: null, revision: null }
    const [repositoryRoot, gitCommonDirectory, revision] = output.trim().split("\n")
    return {
      repositoryRoot: repositoryRoot || null,
      gitCommonDirectory: gitCommonDirectory || null,
      revision: revision || null,
    }
  } catch {
    return { repositoryRoot: null, gitCommonDirectory: null, revision: null }
  }
}

type ScanInput = {
  root: string
  read: InventoryReader
  source?: SourceDefinition
  sourceOrigin?: "profile" | "stored" | "derived"
  signal?: AbortSignal
}
type ImportRow = {
  path: string
  owner: Manifest | undefined
  workspace: string
  category: SourceClass
  use: ImportUse
}
type WorkspacePlan = {
  manifests: Manifest[]
  ownerOf(path: string): Pick<ImportRow, "owner" | "workspace">
  packageFiles: string[]
}
type SourceScan = { sourceHashes: string[]; importRows: ImportRow[] }
type LockCollection = {
  lockByRoot: Map<string, LockData>
  unsupportedLockRoots: Set<string>
  lockDigests: string[]
}

async function readManifests(
  root: string,
  paths: string[],
  input: ScanInput,
  coverage: PackageInventory["coverage"],
  unsupported: PackageInventory["unsupported"],
) {
  const manifests: Manifest[] = []
  for (const path of paths.filter((entry) => entry.split("/").at(-1) === MANIFEST)) {
    input.signal?.throwIfAborted()
    const content = await readWithin(root, path, MAX_MANIFEST_BYTES, input.read, input.signal)
    if (content === undefined) {
      unsupported.push({ path, reason: "manifest unreadable, denied, unsafe or oversized" })
      continue
    }
    try {
      const raw = object(Bun.JSONC.parse(content))
      manifests.push({
        path,
        root: path === MANIFEST ? "" : path.slice(0, -MANIFEST.length - 1),
        name: string(raw.name),
        version: string(raw.version),
        packageManager: string(raw.packageManager),
        dependencies: readDependencies(raw),
        workspacePatterns: manifestPatterns(raw),
      })
      coverage.manifests++
    } catch {
      unsupported.push({ path, reason: "manifest is not valid JSON/JSONC" })
    }
  }
  return manifests
}

async function readWorkspacePatterns(
  root: string,
  paths: string[],
  manifests: Manifest[],
  input: ScanInput,
  unsupported: PackageInventory["unsupported"],
) {
  const workspaceFile = paths.find((path) => path === "pnpm-workspace.yaml")
  const rootPatterns = manifests.find((manifest) => manifest.root === "")?.workspacePatterns ?? []
  if (!workspaceFile) return rootPatterns
  const content = await readWithin(
    root,
    workspaceFile,
    MAX_MANIFEST_BYTES,
    input.read,
    input.signal,
  )
  if (content === undefined) return rootPatterns
  const pnpmPatterns = parsePnpmPatterns(content)
  if (!pnpmPatterns) {
    unsupported.push({
      path: workspaceFile,
      reason: "pnpm workspace manifest is unsupported YAML",
    })
    return rootPatterns
  }
  return [...rootPatterns, ...pnpmPatterns]
}

function parsePnpmPatterns(content: string) {
  try {
    const parsed = object(Bun.YAML.parse(content))
    const packages = parsed.packages
    return Array.isArray(packages)
      ? packages.filter((item): item is string => typeof item === "string")
      : []
  } catch {
    return undefined
  }
}

function planWorkspaces(
  paths: string[],
  manifests: Manifest[],
  patterns: string[],
  selected: Set<string>,
): WorkspacePlan {
  // Membership comes from discovered manifest paths, not permission to read their
  // contents. An unreadable member must not lend its imports to the parent package.
  const memberRoots = paths
    .filter((path) => path.endsWith(`/${MANIFEST}`))
    .map((path) => path.slice(0, -MANIFEST.length - 1))
    .filter((root) => globsMatch(patterns, root))
    .sort((a, b) => b.length - a.length)
  const activeRoots = new Set([...memberRoots, ""])
  const workspaceManifests = manifests.filter((manifest) => activeRoots.has(manifest.root))
  const manifestByRoot = new Map(workspaceManifests.map((manifest) => [manifest.root, manifest]))
  const ownerOf = (path: string) => {
    const workspace = memberRoots.find((root) => path.startsWith(`${root}/`)) ?? ""
    return { workspace, owner: manifestByRoot.get(workspace) }
  }
  const packageFiles = paths.filter((path) => {
    if (!SOURCE.test(path)) return false
    return selected.has(path)
  })
  return { manifests: workspaceManifests, ownerOf, packageFiles }
}

async function scanSourceFile(
  root: string,
  path: string,
  input: ScanInput,
  workspaces: WorkspacePlan,
  coverage: PackageInventory["coverage"],
  unsupported: PackageInventory["unsupported"],
): Promise<SourceScan> {
  const category = classify(path)
  if (category === "vendor") {
    coverage.vendorFiles++
    return { sourceHashes: [], importRows: [] }
  }
  if (category === "generated") {
    coverage.generatedFiles++
    return { sourceHashes: [], importRows: [] }
  }
  const content = await readWithin(root, path, MAX_FILE_BYTES, input.read, input.signal)
  if (content === undefined) {
    const oversized = await lstat(join(root, path))
      .then((stat) => stat.size > MAX_FILE_BYTES)
      .catch(() => false)
    if (oversized) {
      coverage.oversizedFiles++
      unsupported.push({ path, reason: "source exceeds 512 KiB scan bound" })
    } else {
      coverage.deniedFiles++
      unsupported.push({ path, reason: "source unreadable, denied or unsafe" })
    }
    return { sourceHashes: [], importRows: [] }
  }
  const bytes = Buffer.byteLength(content)
  if (coverage.scannedSourceBytes + bytes > MAX_SOURCE_BYTES) {
    coverage.omittedSourceFiles++
    unsupported.push({ path, reason: "aggregate 32 MiB source scan bound reached" })
    return { sourceHashes: [], importRows: [] }
  }
  coverage.scannedSourceBytes += bytes
  coverage.scannedFiles++
  if (category === "test") coverage.testsScanned++
  if (/\$\{[^}]*\b(?:import|require)\s*\(/s.test(content))
    unsupported.push({
      path,
      reason: "template-expression import or require is not statically resolved",
    })
  const lines = content.split("\n")
  const ownership = workspaces.ownerOf(path)
  return {
    sourceHashes: [`${path}\0${digest(content)}`],
    importRows: importUses(content).map((use) => {
      const start = Math.max(0, use.line - 3)
      const end = Math.min(lines.length, use.line + 4)
      const excerpt = lines.slice(start, end).join("\n").slice(0, 1800)
      return {
        path,
        ...ownership,
        category,
        use: { ...use, excerpt },
      }
    }),
  }
}

async function scanSources(
  root: string,
  workspaces: WorkspacePlan,
  input: ScanInput,
  coverage: PackageInventory["coverage"],
  unsupported: PackageInventory["unsupported"],
): Promise<SourceScan> {
  const toScan = workspaces.packageFiles.slice(0, MAX_SOURCE_FILES)
  for (const path of workspaces.packageFiles.slice(MAX_SOURCE_FILES))
    unsupported.push({ path, reason: "source file-count scan bound reached" })
  coverage.omittedSourceFiles += Math.max(0, workspaces.packageFiles.length - toScan.length)
  const scanned: SourceScan = { sourceHashes: [], importRows: [] }
  for (const path of toScan) {
    input.signal?.throwIfAborted()
    const file = await scanSourceFile(root, path, input, workspaces, coverage, unsupported)
    scanned.sourceHashes.push(...file.sourceHashes)
    scanned.importRows.push(...file.importRows)
  }
  return scanned
}

const preferredLockNames: Record<string, ReadonlySet<string>> = {
  bun: new Set(["bun.lock", "bun.lockb"]),
  npm: new Set(["package-lock.json", "npm-shrinkwrap.json"]),
  pnpm: new Set(["pnpm-lock.yaml"]),
  yarn: new Set(["yarn.lock"]),
}

function preferredLockPath(candidates: string[], preferredManager: string | undefined) {
  const names = preferredManager ? preferredLockNames[preferredManager] : undefined
  return names ? candidates.find((path) => names.has(path.split("/").at(-1)!)) : undefined
}

function managerForLock(path: string) {
  const name = path.split("/").at(-1)!
  if (name === "bun.lock" || name === "bun.lockb") return "bun"
  if (name === "package-lock.json" || name === "npm-shrinkwrap.json") return "npm"
  if (name === "pnpm-lock.yaml") return "pnpm"
  return "yarn"
}

async function readLockGroup(
  root: string,
  lockRoot: string,
  candidates: string[],
  preferredManager: string | undefined,
  input: ScanInput,
  collected: LockCollection,
  unsupported: PackageInventory["unsupported"],
) {
  const lockPath = preferredLockPath(candidates, preferredManager) ?? lockfileOf(candidates)!
  if (candidates.length > 1)
    unsupported.push({
      path: lockRoot,
      reason: `multiple lockfiles for workspace (${candidates.join(", ")}); using ${lockPath}`,
    })
  const lockText = await readWithin(
    root,
    lockPath,
    MAX_MANIFEST_BYTES * 4,
    input.read,
    input.signal,
  )
  if (lockText === undefined) {
    collected.unsupportedLockRoots.add(lockRoot)
    unsupported.push({ path: lockPath, reason: "lockfile unreadable, denied, unsafe or oversized" })
    return
  }
  const manager = managerForLock(lockPath)
  const lockDigest = digest(lockText)
  collected.lockDigests.push(`${lockPath}\0${lockDigest}`)
  try {
    const raw =
      manager === "bun" || manager === "npm" ? Bun.JSONC.parse(lockText) : Bun.YAML.parse(lockText)
    collected.lockByRoot.set(lockRoot, { manager, hash: lockDigest, raw, root: lockRoot })
  } catch {
    collected.unsupportedLockRoots.add(lockRoot)
    unsupported.push({
      path: lockPath,
      reason: `${manager} lockfile could not be parsed by the native reader`,
    })
  }
}

async function collectLocks(
  root: string,
  paths: string[],
  workspaces: WorkspacePlan,
  input: ScanInput,
  coverage: PackageInventory["coverage"],
  unsupported: PackageInventory["unsupported"],
): Promise<LockCollection> {
  const lockCandidates = paths.filter((path) =>
    LOCK_NAMES.includes(path.split("/").at(-1) as (typeof LOCK_NAMES)[number]),
  )
  const activeRoots = new Set(workspaces.manifests.map((manifest) => manifest.root))
  const scopedLocks = lockCandidates.filter((path) => {
    const directory = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""
    return activeRoots.has(directory)
  })
  const groups = new Map<string, string[]>()
  for (const path of scopedLocks) {
    const directory = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""
    groups.set(directory, [...(groups.get(directory) ?? []), path])
  }
  coverage.lockfiles = scopedLocks.length
  const rootManager = workspaces.manifests.find((manifest) => manifest.root === "")?.packageManager
  const preferredManager = rootManager?.split("@")[0]
  const collected: LockCollection = {
    lockByRoot: new Map(),
    unsupportedLockRoots: new Set(),
    lockDigests: [],
  }
  for (const [lockRoot, candidates] of groups)
    await readLockGroup(root, lockRoot, candidates, preferredManager, input, collected, unsupported)
  if (collected.lockByRoot.size === 0 && collected.unsupportedLockRoots.size === 0)
    unsupported.push({
      path: "",
      reason: "no supported JS package-manager lockfile found for an active workspace",
    })
  return collected
}

function resolveRowVersion(
  row: ImportRow,
  workspaces: WorkspacePlan,
  locks: LockCollection,
  name: string,
) {
  const dependency = dependencyFor(row.owner, name)
  const workspacePackage = workspaceDependency(dependency, workspaces, name)
  if (workspacePackage)
    return {
      dependency,
      workspacePackage,
      version: workspacePackage.version,
      status: workspacePackage.version ? ("resolved" as const) : ("missing" as const),
    }
  if (!dependency)
    return {
      dependency,
      workspacePackage,
      version: null,
      status: row.workspace && !row.owner ? ("unsupported" as const) : ("undeclared" as const),
    }
  const importer = row.workspace
  if (
    locks.unsupportedLockRoots.has(importer) ||
    (!locks.lockByRoot.has(importer) && !locks.lockByRoot.has(""))
  )
    return { dependency, workspacePackage, version: null, status: "unsupported" as const }
  const resolution = lockResolution(
    locks.lockByRoot.get(importer) ?? locks.lockByRoot.get(""),
    importer,
    name,
    dependency.requested,
  )
  return { dependency, workspacePackage, ...resolution }
}

function workspaceDependency(
  dependency: ReturnType<typeof dependencyFor>,
  workspaces: WorkspacePlan,
  name: string,
) {
  return dependency?.requested.startsWith("workspace:")
    ? workspaces.manifests.find((manifest) => manifest.name === name)
    : undefined
}

function newPackageUse(
  row: ImportRow,
  name: string,
  resolution: ReturnType<typeof resolveRowVersion>,
  status: PackageUse["versionStatus"],
): PackageUse {
  return {
    name,
    version: resolution.version,
    versionStatus: status,
    requested: resolution.dependency?.requested ?? null,
    workspace: row.workspace,
    files: 0,
    imports: 0,
    apis: [],
    locations: [],
    sourceClasses: { product: 0, test: 0, generated: 0, vendor: 0 },
    unsupported: [],
  }
}

function addPackageOccurrence(use: PackageUse, row: ImportRow) {
  use.imports++
  use.sourceClasses[row.category]++
  const location = use.locations.find((location) => location.path === row.path)
  if (location) {
    location.apis = [...new Set([...location.apis, ...row.use.apis])].sort()
  } else {
    use.files++
    use.locations.push({
      path: row.path,
      line: row.use.line,
      sourceClass: row.category,
      apis: [...row.use.apis].sort(),
    })
  }
  use.apis = [...new Set([...use.apis, ...row.use.apis])].sort()
  if (row.use.unsupported) use.unsupported.push(row.use.unsupported)
}

function recordPackageUse(
  row: ImportRow,
  name: string,
  resolution: ReturnType<typeof resolveRowVersion>,
  aggregated: Map<string, PackageUse>,
) {
  const { status } = resolution
  const workspace = row.workspace
  const key = JSON.stringify([workspace, name, resolution.version, status])
  let use = aggregated.get(key)
  if (!use) {
    use = newPackageUse(row, name, resolution, status)
    aggregated.set(key, use)
  }
  addPackageOccurrence(use, row)
  if (status === "undeclared") {
    const note = `import is not declared by workspace ${workspace || "."}`
    if (!use.unsupported.includes(note)) use.unsupported.push(note)
  }
  return status
}

function addImportRow(
  row: ImportRow,
  workspaces: WorkspacePlan,
  locks: LockCollection,
  aggregated: Map<string, PackageUse>,
  unsupported: PackageInventory["unsupported"],
) {
  const name = packageName(row.use.specifier)
  if (!name) {
    if (row.use.unsupported) unsupported.push({ path: row.path, reason: row.use.unsupported })
    else {
      const reason = unversionedModule(row.use.specifier)
      if (reason) unsupported.push({ path: row.path, reason: `${row.use.specifier}: ${reason}` })
    }
    return false
  }
  const resolution = resolveRowVersion(row, workspaces, locks, name)
  return recordPackageUse(row, name, resolution, aggregated) !== "resolved"
}

function aggregateImports(
  rows: ImportRow[],
  workspaces: WorkspacePlan,
  locks: LockCollection,
  unsupported: PackageInventory["unsupported"],
) {
  const aggregated = new Map<string, PackageUse>()
  let dynamicImports = 0
  let unresolvedImports = 0
  for (const row of rows) {
    if (row.use.dynamic) dynamicImports++
    if (addImportRow(row, workspaces, locks, aggregated, unsupported)) unresolvedImports++
  }
  const packages = [...aggregated.values()]
    .map((entry) => ({
      ...entry,
      locations: entry.locations.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line),
      unsupported: [...new Set(entry.unsupported)].sort(),
    }))
    .sort(
      (a, b) =>
        b.imports - a.imports ||
        a.name.localeCompare(b.name) ||
        a.workspace.localeCompare(b.workspace),
    )
  return { packages, dynamicImports, unresolvedImports }
}

function representativeSources(rows: ImportRow[]) {
  return [
    ...new Map(
      rows.flatMap((row) => {
        const name = packageName(row.use.specifier)
        if (!name || !row.use.excerpt) return []
        const key = `${row.path}:${row.use.line}:${name}`
        return [
          [
            key,
            {
              path: row.path,
              line: row.use.line,
              sourceClass: row.category,
              packageName: name,
              excerpt: row.use.excerpt,
            },
          ] as const,
        ]
      }),
    ).values(),
  ]
    .sort(
      (a, b) =>
        a.sourceClass.localeCompare(b.sourceClass) ||
        a.path.localeCompare(b.path) ||
        a.line - b.line ||
        a.packageName.localeCompare(b.packageName),
    )
    .slice(0, 250)
}

function manifestHashOf(manifests: Manifest[]) {
  return digest(
    JSON.stringify(
      manifests
        .map((manifest) => ({
          path: manifest.path,
          name: manifest.name,
          version: manifest.version,
          packageManager: manifest.packageManager,
          workspacePatterns: manifest.workspacePatterns,
          dependencies: [...manifest.dependencies]
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([name, dependency]) => [name, dependency.requested, dependency.kind]),
        }))
        .sort((left, right) => left.path.localeCompare(right.path)),
    ),
  )
}

function lockMetadata(locks: LockCollection) {
  const managers = [...new Set([...locks.lockByRoot.values()].map((lock) => lock.manager))]
  return {
    manager: managers.length === 0 ? null : managers.length === 1 ? managers[0]! : "mixed",
    hash: locks.lockDigests.length ? digest(locks.lockDigests.sort().join("\n")) : null,
  }
}

export async function scanPackageUsage(input: ScanInput): Promise<PackageInventory> {
  const root = await realpath(resolve(input.root)).catch(() => resolve(input.root))
  const paths = await packageInventoryFiles(root)
  const sourceOrigin = input.sourceOrigin ?? (input.source === undefined ? "derived" : "profile")
  const originalSource = input.source ?? (await deriveSourceDefinition(root))
  const source =
    sourceOrigin !== "derived"
      ? originalSource
      : {
          ...originalSource,
          include: originalSource.include.map((pattern) =>
            pattern.replace(/\.(?:ts|tsx)$/, ".{ts,tsx,js,jsx,mts,cts,mjs,cjs}"),
          ),
        }
  const selected = new Set(await sourceFiles(root, source, { anyExtension: true }))
  const unsupported: PackageInventory["unsupported"] = []
  const coverage: PackageInventory["coverage"] = {
    selectedSourceFiles: selected.size,
    scannedFiles: 0,
    deniedFiles: 0,
    oversizedFiles: 0,
    omittedSourceFiles: 0,
    scannedSourceBytes: 0,
    generatedFiles: 0,
    vendorFiles: 0,
    testsScanned: 0,
    dynamicImports: 0,
    unresolvedImports: 0,
    manifests: 0,
    lockfiles: 0,
  }
  const manifests = await readManifests(root, paths, input, coverage, unsupported)
  const patterns = await readWorkspacePatterns(root, paths, manifests, input, unsupported)
  const workspacePlan = planWorkspaces(paths, manifests, patterns, selected)
  const scanned = await scanSources(root, workspacePlan, input, coverage, unsupported)
  const locks = await collectLocks(root, paths, workspacePlan, input, coverage, unsupported)
  const lockMetadataValue = lockMetadata(locks)
  const aggregation = aggregateImports(scanned.importRows, workspacePlan, locks, unsupported)
  const packageManager = [
    ...new Set(
      workspacePlan.manifests.flatMap((manifest) =>
        manifest.packageManager ? [manifest.packageManager] : [],
      ),
    ),
  ]
  const worktree = await worktreeFacts(root)
  const manifestHash = manifestHashOf(workspacePlan.manifests)
  const sourceHash = digest(scanned.sourceHashes.sort().join("\n"))
  const inventoryHash = digest(
    JSON.stringify({
      root,
      worktree,
      manifestHash,
      lockHash: lockMetadataValue.hash,
      sourceHash,
      sourceDefinition: source,
      sourceOrigin,
      packages: aggregation.packages,
    }),
  )
  return {
    workspaceDirectory: root,
    worktreeIdentity: {
      repositoryRoot: worktree.repositoryRoot,
      gitCommonDirectory: worktree.gitCommonDirectory,
    },
    sourceRevision: worktree.revision,
    sourceIdentity: worktree.revision ? "git-head" : "unavailable",
    sourceOrigin,
    sourceDefinition: source,
    lockManager: lockMetadataValue.manager,
    manifestHash,
    lockHash: lockMetadataValue.hash,
    sourceHash,
    inventoryHash,
    packageManager,
    workspaces: workspacePlan.manifests.map(({ root: path, name, version }) => ({
      path,
      name,
      version,
    })),
    packages: aggregation.packages,
    representativeSources: representativeSources(scanned.importRows),
    unsupported: unsupported.sort(
      (a, b) => a.path.localeCompare(b.path) || a.reason.localeCompare(b.reason),
    ),
    coverage: {
      ...coverage,
      dynamicImports: aggregation.dynamicImports,
      unresolvedImports: aggregation.unresolvedImports,
    },
  }
}
