import { lstat } from "node:fs/promises"
import { validSourcePath } from "../../context/source.ts"
import { posix, join } from "node:path"
import { packageInventoryFiles } from "../../context/repo-map.ts"
import {
  patternDirectory,
  patternMatches,
  protectedPaths,
  type ScopeModel,
} from "../../runner/scope.ts"
import { importUses } from "../source-analysis.ts"
import { platformOf, type Signal, type Platform } from "./platforms.ts"

export type Area = { path: string; platforms: Platform[]; ambiguous: boolean; evidence: string }
type EvidenceInput = {
  root: string
  scope: ScopeModel
  read: (path: string, bytes: number) => Promise<string | undefined>
  hints: (workspace: string) => string[]
  signal: AbortSignal
}

const source = /\.[cm]?[jt]sx?$/i
const wildcard = /[*?{}[\]]/
function platformsFor(signals: Set<Signal>): Pick<Area, "platforms" | "ambiguous"> | undefined {
  const explicit = [...signals].filter((s): s is Platform => s !== "react")
  if (explicit.length) return { platforms: explicit, ambiguous: explicit.length > 1 }
  if (signals.has("react")) return { platforms: ["react-native", "react-web"], ambiguous: true }
}

export async function scopeAreas(input: EvidenceInput): Promise<Area[]> {
  const { scope, signal } = input
  const create = new Set(scope.create.map((item) => item.path))
  const patterns = [...scope.edit, ...create]
  const files = patterns.some((p) => wildcard.test(p))
    ? await packageInventoryFiles(input.root, signal)
    : []
  const manifests = new Set(
    files
      .filter((file) => posix.basename(file) === "package.json")
      .map((file) => posix.dirname(file)),
  )
  const paths = new Set<string>()
  for (const pattern of patterns) {
    if (!wildcard.test(pattern)) {
      if (source.test(pattern) || pattern.endsWith("/")) paths.add(pattern)
      continue
    }
    const matches = files.filter(
      (path) =>
        source.test(path) && patternMatches(pattern, path) && !protectedPaths([path], scope).length,
    )
    if (matches.length <= 40) {
      for (const path of matches) paths.add(path)
    } else {
      for (const file of matches) {
        let dir = posix.dirname(file)
        while (dir !== "." && !manifests.has(dir)) dir = posix.dirname(dir)
        if (manifests.has(dir)) paths.add(dir === "." ? "package.json" : dir + "/")
      }
    }
    if (
      !matches.length &&
      create.has(pattern) &&
      patternDirectory(pattern) &&
      !files.some((path) => patternMatches(pattern, path))
    )
      paths.add(patternDirectory(pattern) + "/")
  }
  if (paths.size > 40) return []
  const directories = new Map<string, Promise<string | undefined>>()
  function nearest(dir: string): Promise<string | undefined> {
    let result = directories.get(dir)
    if (!result) {
      result = (async () => {
        signal.throwIfAborted()
        try {
          const stat = await lstat(join(input.root, dir, "package.json"))
          return stat.isFile() ? dir : undefined
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dir === ".") return undefined
          return nearest(posix.dirname(dir))
        }
      })()
      directories.set(dir, result)
    }
    return result
  }
  const readable = new Map<string, Promise<Set<Signal>>>()
  function signals(path: string) {
    let result = readable.get(path)
    if (!result) {
      result = (async () => {
        signal.throwIfAborted()
        const manifest = posix.basename(path) === "package.json"
        const raw = await input.read(path, manifest ? 128_000 : 96_000)
        const found = new Set<Signal>()
        if (!raw) return found
        let names: string[]
        if (manifest) {
          let data: Record<string, unknown> | null
          try {
            data = Bun.JSONC.parse(raw) as Record<string, unknown> | null
          } catch {
            return found
          }
          names = ["dependencies", "peerDependencies", "optionalDependencies"].flatMap((k) =>
            Object.keys(data?.[k] ?? {}),
          )
        } else names = importUses(raw).map((use) => use.specifier)
        for (const name of names) {
          const platform = platformOf(name)
          if (platform) found.add(platform)
        }
        return found
      })()
      readable.set(path, result)
    }
    return result
  }
  const areas: Area[] = []
  for (const path of paths) {
    const relative = path.replace(/\/$/, "")
    if (!validSourcePath(relative) || protectedPaths([path, relative], scope).length) continue
    const dir = await nearest(path.endsWith("/") ? relative : posix.dirname(relative))
    const direct = source.test(path) ? await signals(path) : new Set<Signal>()
    const concrete = platformsFor(direct)
    if (concrete && [...direct].some((p) => p !== "react")) {
      areas.push({ path, ...concrete, evidence: "scoped imports: " + [...direct].join(", ") })
      continue
    }
    const inherited = new Set(direct)
    if (dir !== undefined) {
      const declared = await signals(posix.join(dir, "package.json"))
      for (const p of declared) inherited.add(p)
      for (const hint of input.hints(dir === "." ? "" : dir)) {
        if (
          !validSourcePath(hint) ||
          (await nearest(posix.dirname(hint))) !== dir ||
          protectedPaths([hint], scope).length
        )
          continue
        for (const p of await signals(hint)) inherited.add(p)
      }
    }
    const area = platformsFor(inherited)
    if (area)
      areas.push({
        path,
        ...area,
        evidence: "package or scoped imports: " + [...inherited].join(", "),
      })
  }
  return areas
}
