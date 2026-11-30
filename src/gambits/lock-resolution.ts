import { relative } from "node:path"

export type LockData = {
  manager: string
  hash: string
  raw: unknown
  root: string
}

const object = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
const string = (value: unknown) => (typeof value === "string" ? value : null)

function packageVersionFromKey(key: string, expectedName: string) {
  if (!key.startsWith(expectedName + "@")) return undefined
  const rest = key.slice(expectedName.length + 1)
  return (rest.startsWith("npm:") ? rest.slice(rest.lastIndexOf("@") + 1) : rest).split(/[(_]/)[0]
}

function selectResolvedVersion(versions: string[], requested: string) {
  const unique = [...new Set(versions)]
  if (!unique.length) return { version: null, status: "missing" as const }
  if (/^(?:file:|link:|git(?:\+|:)|https?:|github:|workspace:)/i.test(requested))
    return { version: null, status: "unsupported" as const }
  const range = requested.startsWith("npm:")
    ? requested.slice(requested.lastIndexOf("@") + 1)
    : requested
  const matching = unique.filter((version) => {
    try {
      return Bun.semver.satisfies(version, range)
    } catch {
      return false
    }
  })
  if (matching.length === 1) return { version: matching[0]!, status: "resolved" as const }
  if (matching.length > 1 || unique.length > 1)
    return { version: null, status: "ambiguous" as const }
  if (/^(?:[v\d*^~<>=]|x(?:\.|$))/i.test(range))
    return { version: null, status: "missing" as const }
  return { version: unique[0]!, status: "resolved" as const }
}

function npmVersion(lock: LockData, importer: string, name: string, requested: string) {
  const packages = object(object(lock.raw).packages)
  const importerPath = relative(lock.root, importer) || ""
  const key = `${importerPath ? `${importerPath}/` : ""}node_modules/${name}`
  const installed = object(packages[key])
  const resolved =
    string(installed.version) === null ? object(packages[`node_modules/${name}`]) : installed
  const versions = [string(resolved.version)].filter((version): version is string =>
    Boolean(version),
  )
  return selectResolvedVersion(versions, requested)
}

function bunVersion(lock: LockData, importer: string, name: string, requested: string) {
  const data = object(lock.raw)
  const importerPath = relative(lock.root, importer) || ""
  const importerRow = object(object(data.workspaces)[importerPath])
  const installed = [
    importerRow.dependencies,
    importerRow.devDependencies,
    importerRow.optionalDependencies,
  ]
    .map((section) => object(section)[name])
    .find((entry) => entry !== undefined)
  if (installed === undefined) return { version: null, status: "missing" as const }
  const entries = object(data.packages)[name]
  const records = Array.isArray(entries) ? [entries] : []
  const versions = records
    .map((record) => (Array.isArray(record) ? string(record[0]) : null))
    .map((key) => (key ? packageVersionFromKey(key, name) : undefined))
    .filter((version): version is string => Boolean(version))
  return selectResolvedVersion(versions, requested)
}

function pnpmVersion(lock: LockData, importer: string, name: string, requested: string) {
  const data = object(lock.raw)
  const importerPath = relative(lock.root, importer) || "."
  const importerRow = object(object(data.importers)[importerPath])
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const entry = object(object(importerRow[section])[name])
    if (!string(entry.version)) continue
    const version = string(entry.version)!.split(/[(_]/)[0]!
    return selectResolvedVersion([version], requested)
  }
  const versions = Object.keys(object(data.packages))
    .map((key) => packageVersionFromKey(key.replace(/^\/+/, ""), name))
    .filter((version): version is string => Boolean(version))
  return selectResolvedVersion(versions, requested)
}

function yarnVersion(lock: LockData, name: string, requested: string) {
  const parsed = object(lock.raw)
  const selectors = Object.entries(parsed).filter(([selector]) =>
    selector.split(/,\s*/).some((entry) => entry.startsWith(`${name}@`)),
  )
  const versions = selectors
    .map(([, entry]) => string(object(entry).version))
    .filter((version): version is string => Boolean(version))
  return selectResolvedVersion(versions, requested)
}

export function lockResolution(
  lock: LockData | undefined,
  importer: string,
  name: string,
  requested: string,
) {
  if (!lock) return { version: null, status: "missing" as const }
  if (lock.manager === "npm") return npmVersion(lock, importer, name, requested)
  if (lock.manager === "bun") return bunVersion(lock, importer, name, requested)
  if (lock.manager === "pnpm") return pnpmVersion(lock, importer, name, requested)
  if (lock.manager === "yarn") return yarnVersion(lock, name, requested)
  return { version: null, status: "unsupported" as const }
}
