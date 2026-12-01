import { dirname, join, normalize, relative } from "node:path"
import ts from "typescript-ls"
import type { ParsedTypeScriptEntry } from "./types.ts"
import type { TypeScriptSurfaceGapCode } from "./types.ts"
import type { TypeScriptReviewSideRequest } from "./language-service-protocol.ts"

const ROOT = "/lazers"
const normalizePath = (path: string) => normalize(path).replaceAll("\\", "/")
const absolutePath = (path: string) => normalizePath(join(ROOT, path))

interface MatchFiles {
  (
    path: string,
    extensions: readonly string[] | undefined,
    excludes: readonly string[] | undefined,
    includes: readonly string[] | undefined,
    useCaseSensitiveFileNames: boolean,
    currentDirectory: string,
    depth: number | undefined,
    getFileSystemEntries: (path: string) => { files: string[]; directories: string[] },
    realpath: (path: string) => string,
  ): string[]
}

interface MatchFilesModule {
  matchFiles?: MatchFiles
}

export interface TypeScriptProject {
  service: ts.LanguageService
  entries: readonly ParsedTypeScriptEntry[]
  sources: ReadonlyMap<string, string>
  configured: boolean
  configValid: boolean
  configurationGap?: Extract<
    TypeScriptSurfaceGapCode,
    "configuration-unavailable" | "configuration-invalid" | "configuration-ambiguous"
  >
  resolveModule(specifier: string, containingFile: string): string | undefined
}

interface VirtualFiles {
  readFile(path: string): string | undefined
  fileExists(path: string): boolean
  readDirectory(
    root: string,
    extensions?: readonly string[],
    excludes?: readonly string[],
    includes?: readonly string[],
    depth?: number,
  ): string[]
  directoryExists(path: string): boolean
  getDirectories(path: string): string[]
}

function sourceFiles(side: TypeScriptReviewSideRequest): Map<string, string> {
  return new Map(
    side.files
      .filter((file) => file.kind === "source")
      .map((file) => [absolutePath(file.path), file.text]),
  )
}

function capturedFiles(side: TypeScriptReviewSideRequest): Map<string, string> {
  return new Map(side.files.map((file) => [absolutePath(file.path), file.text]))
}

function fileSystemEntries(
  files: ReadonlyMap<string, string>,
): Map<string, { files: string[]; directories: string[] }> {
  const entries = new Map<string, { files: Set<string>; directories: Set<string> }>()
  for (const file of files.keys()) {
    const segments = file.split("/").filter(Boolean)
    const name = segments.pop()
    if (!name) continue
    let parent = "/"
    for (const segment of segments) {
      const parentEntry = entries.get(parent) ?? {
        files: new Set<string>(),
        directories: new Set<string>(),
      }
      parentEntry.directories.add(segment)
      entries.set(parent, parentEntry)
      parent = parent === "/" ? `/${segment}` : `${parent}/${segment}`
    }
    const parentEntry = entries.get(parent) ?? {
      files: new Set<string>(),
      directories: new Set<string>(),
    }
    parentEntry.files.add(name)
    entries.set(parent, parentEntry)
  }
  return new Map(
    [...entries].map(([path, value]) => [
      path,
      { files: [...value.files], directories: [...value.directories] },
    ]),
  )
}

function virtualFiles(files: ReadonlyMap<string, string>): VirtualFiles {
  const directories = fileSystemEntries(files)
  const readFile = (path: string) => files.get(normalizePath(path))
  return {
    readFile,
    fileExists: (path) => files.has(normalizePath(path)),
    readDirectory(root, extensions, excludes, includes, depth) {
      const matchFiles = (ts as unknown as MatchFilesModule).matchFiles
      if (!matchFiles) return [...files.keys()].filter((path) => path.startsWith(root))
      return matchFiles(
        root,
        extensions,
        excludes,
        includes,
        true,
        ROOT,
        depth,
        (path) => directories.get(normalizePath(path)) ?? { files: [], directories: [] },
        normalizePath,
      )
    },
    directoryExists: (path) => directories.has(normalizePath(path)),
    getDirectories: (path) => directories.get(normalizePath(path))?.directories ?? [],
  }
}

function configFile(side: TypeScriptReviewSideRequest) {
  return side.files.filter(
    (file) =>
      file.kind === "config" &&
      (file.path.endsWith("/tsconfig.json") ||
        file.path === "tsconfig.json" ||
        file.path.endsWith("/jsconfig.json") ||
        file.path === "jsconfig.json"),
  )
}

function projectOptions(
  options: ts.CompilerOptions,
  entries: readonly ParsedTypeScriptEntry[],
): ts.CompilerOptions {
  const paths = { ...options.paths }
  const baseUrl = options.baseUrl ?? ROOT
  for (const entry of entries) {
    if (!entry.targetPath) continue
    const specifier =
      entry.subpath === "." ? entry.packageName : `${entry.packageName}${entry.subpath.slice(1)}`
    paths[specifier] ??= [relative(baseUrl, absolutePath(entry.targetPath))]
  }
  return {
    ...options,
    baseUrl,
    paths,
    module: options.module ?? ts.ModuleKind.ESNext,
    moduleResolution: options.moduleResolution ?? ts.ModuleResolutionKind.Bundler,
    target: options.target ?? ts.ScriptTarget.ESNext,
    jsx: options.jsx ?? ts.JsxEmit.Preserve,
    allowJs: true,
    allowImportingTsExtensions: true,
    noEmit: true,
    composite: false,
    incremental: false,
    skipLibCheck: true,
  }
}

function parsedConfiguration(
  side: TypeScriptReviewSideRequest,
  configFiles: ReturnType<typeof configFile>,
  files: VirtualFiles,
  entries: readonly ParsedTypeScriptEntry[],
): {
  options: ts.CompilerOptions
  roots: string[]
  configured: boolean
  valid: boolean
  gap?: TypeScriptProject["configurationGap"]
} {
  const entryRoots = entries.flatMap((entry) =>
    entry.targetPath ? [absolutePath(entry.targetPath)] : [],
  )
  const fallback = {
    options: projectOptions({}, entries),
    roots: [...new Set([...sourceFiles(side).keys(), ...entryRoots])],
    configured: false,
    valid: false,
  }
  if (configFiles.length === 0)
    return { ...fallback, valid: true, gap: "configuration-unavailable" }
  if (configFiles.length !== 1)
    return { ...fallback, configured: true, gap: "configuration-ambiguous" }
  const config = configFiles[0]
  if (!config) return { ...fallback, configured: true, gap: "configuration-invalid" }
  const path = absolutePath(config.path)
  const parsedJson = ts.parseConfigFileTextToJson(path, config.text)
  if (parsedJson.error) return { ...fallback, configured: true, gap: "configuration-invalid" }
  const parsed = ts.parseJsonConfigFileContent(
    parsedJson.config,
    {
      useCaseSensitiveFileNames: true,
      readDirectory: files.readDirectory,
      fileExists: files.fileExists,
      readFile: files.readFile,
    },
    dirname(path),
    undefined,
    path,
  )
  const roots = parsed.fileNames.filter(files.fileExists)
  return {
    options: projectOptions(parsed.options, entries),
    roots: [...new Set([...roots, ...entryRoots])],
    configured: true,
    valid: parsed.errors.length === 0,
    ...(parsed.errors.length > 0 ? { gap: "configuration-invalid" as const } : {}),
  }
}

function serviceHost(
  files: VirtualFiles,
  options: ts.CompilerOptions,
  rootFiles: readonly string[],
): ts.LanguageServiceHost {
  const libDirectory = normalizePath(dirname(ts.getDefaultLibFilePath(options)))
  const isLibraryFile = (path: string) =>
    normalizePath(path).startsWith(`${libDirectory}/`) && ts.sys.fileExists(path)
  const readCapturedOrLibrary = (path: string) =>
    files.readFile(path) ?? (isLibraryFile(path) ? ts.sys.readFile(path) : undefined)
  const fileExists = (path: string) => files.fileExists(path) || isLibraryFile(path)
  const host: ts.LanguageServiceHost = {
    getCompilationSettings: () => options,
    getScriptFileNames: () => [...rootFiles],
    getScriptVersion: () => "1",
    getScriptSnapshot(path) {
      const text = readCapturedOrLibrary(path)
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text)
    },
    getCurrentDirectory: () => ROOT,
    getDefaultLibFileName: ts.getDefaultLibFileName,
    fileExists,
    readFile: readCapturedOrLibrary,
    directoryExists: (path) =>
      files.directoryExists(path) ||
      normalizePath(path) === libDirectory ||
      normalizePath(path).startsWith(`${libDirectory}/`),
    getDirectories: files.getDirectories,
    readDirectory: files.readDirectory,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    realpath: normalizePath,
    resolveModuleNames(moduleNames, containingFile) {
      return moduleNames.map(
        (specifier) =>
          ts.resolveModuleName(specifier, containingFile, options, {
            fileExists,
            readFile: readCapturedOrLibrary,
            directoryExists: files.directoryExists,
            getCurrentDirectory: () => ROOT,
            getDirectories: files.getDirectories,
            realpath: normalizePath,
            useCaseSensitiveFileNames: true,
          }).resolvedModule,
      )
    },
    getProjectVersion: () => "1",
    getTypeRootsVersion: () => 1,
    getCancellationToken: () => ({
      isCancellationRequested: () => false,
      throwIfCancellationRequested: () => undefined,
    }),
  }
  return host
}

export function createTypeScriptProject(side: TypeScriptReviewSideRequest): TypeScriptProject {
  const allFiles = capturedFiles(side)
  const sources = sourceFiles(side)
  const files = virtualFiles(allFiles)
  const config = parsedConfiguration(side, configFile(side), files, side.entries)
  const host = serviceHost(files, config.options, config.roots)
  const service = ts.createLanguageService(host, ts.createDocumentRegistry())
  return {
    service,
    entries: side.entries,
    sources,
    configured: config.configured,
    configValid: config.valid,
    ...(config.gap ? { configurationGap: config.gap } : {}),
    resolveModule(specifier, containingFile) {
      return ts.resolveModuleName(specifier, containingFile, config.options, host).resolvedModule
        ?.resolvedFileName
    },
  }
}

export function absoluteSourcePath(path: string): string {
  return absolutePath(path)
}

export function relativeSourcePath(path: string): string | undefined {
  const normalized = normalizePath(path)
  return normalized.startsWith(`${ROOT}/`) ? normalized.slice(ROOT.length + 1) : undefined
}
