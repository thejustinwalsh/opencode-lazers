import type { TestCommentSourcePair } from "../providers/test-comment/contract.ts"
import type { FindingInventory } from "./inventory.ts"

const SIDES = ["base", "head"] as const
type Side = (typeof SIDES)[number]
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
const SOURCE_EXTENSION = /\.[cm]?[jt]sx?$/
const TEST_SUFFIX = /\.(?:test|spec)$/
const TEST_DIRECTORY = /(^|\/)(?:test|tests|__tests__)\//
const LIMIT = 50

function isTestPath(path: string) {
  return TEST_SUFFIX.test(path.replace(SOURCE_EXTENSION, "")) || TEST_DIRECTORY.test(path)
}

function conventionalPaths(path: string) {
  const stem = path.replace(SOURCE_EXTENSION, "")
  if (isTestPath(path)) {
    const name = stem.replace(TEST_SUFFIX, "")
    return [name, name.replace(TEST_DIRECTORY, "$1src/")].flatMap((base) =>
      EXTENSIONS.map((extension) => `${base}${extension}`),
    )
  }
  const testStems = [
    stem,
    ...["test", "tests", "__tests__"].map((dir) => stem.replace(/(^|\/)src\//, `$1${dir}/`)),
  ]
  return testStems.flatMap((base) =>
    (base === stem ? [".test", ".spec"] : ["", ".test", ".spec"]).flatMap((suffix) =>
      EXTENSIONS.map((ext) => `${base}${suffix}${ext}`),
    ),
  )
}

function exactMoves(inventory: FindingInventory, paths: readonly string[]) {
  const moves = new Map<string, string>()
  const addedObjects = new Set(
    paths.flatMap((path) => {
      const file = inventory.file("head", path)
      return file?.status === "added" && file.objectID ? [file.objectID] : []
    }),
  )
  for (const path of paths) {
    const base = inventory.file("base", path)
    if (
      base?.status !== "deleted" ||
      !base.objectID ||
      base.kind !== "text" ||
      !addedObjects.has(base.objectID) ||
      inventory.file("head", path)?.kind !== "absent"
    )
      continue
    // Capture uses --no-renames. A unique pinned blob on each side is the same
    // exact-move evidence used for discussion relocation, not a similarity guess.
    const head = inventory.uniqueObjectPath("head", base.objectID)
    if (!head || !SOURCE_EXTENSION.test(head) || isTestPath(path) !== isTestPath(head)) continue
    if (
      inventory.file("head", head)?.status !== "added" ||
      inventory.file("base", head)?.kind !== "absent"
    )
      continue
    if (inventory.uniqueObjectPath("base", base.objectID) === path) moves.set(path, head)
  }
  return moves
}

function findPairs(
  changed: readonly string[],
  pairFor: (path: string) => TestCommentSourcePair | undefined,
  canonical: (path: string) => string,
  inventory: FindingInventory,
) {
  const pairs = new Map<string, { source: TestCommentSourcePair; test: TestCommentSourcePair }>()
  const counterparts = new Map<string, string | undefined>()
  const uniqueCounterpart = (path: string, pair: TestCommentSourcePair) => {
    if (counterparts.has(path)) return counterparts.get(path)
    const matches = new Set<string>()
    for (const side of SIDES) {
      const pin = pair[side]
      if (!pin) continue
      for (const candidate of new Set(conventionalPaths(pin.path))) {
        if (isTestPath(candidate) === isTestPath(path)) continue
        const file = inventory.file(side, candidate)
        if (file && file.kind !== "absent") matches.add(canonical(candidate))
      }
    }
    const match = matches.size === 1 ? matches.values().next().value : undefined
    counterparts.set(path, match)
    return match
  }
  for (const path of changed) {
    const pair = pairFor(path)
    if (!pair) continue
    const otherPath = uniqueCounterpart(path, pair)
    if (!otherPath) continue
    const other = pairFor(otherPath)
    if (!other || uniqueCounterpart(otherPath, other) !== path) continue
    const [sourcePath, testPath] = isTestPath(path) ? [otherPath, path] : [path, otherPath]
    pairs.set(JSON.stringify([sourcePath, testPath]), {
      source: isTestPath(path) ? other : pair,
      test: isTestPath(path) ? pair : other,
    })
    if (pairs.size > LIMIT) break
  }
  return [...pairs.values()]
}

export function selectTestCommentCandidates(inventory: FindingInventory) {
  const base = inventory.paths("base", true)
  const head = inventory.paths("head", true)
  const paths = [...new Set([...base.paths, ...head.paths])].sort()
  let incomplete =
    !base.complete || !head.complete || paths.length !== inventory.comparison.changedCount
  const eligible = paths.filter((path) => SOURCE_EXTENSION.test(path))
  const moves = incomplete ? new Map<string, string>() : exactMoves(inventory, eligible)
  const oldPaths = new Map([...moves].map(([before, after]) => [after, before]))
  const canonical = (path: string) => moves.get(path) ?? path
  const changed = [...new Set(eligible.map(canonical))].sort()
  const pairsByPath = new Map<string, TestCommentSourcePair | undefined>()
  const pin = (side: Side, path: string) => {
    const file = inventory.file(side, path)
    if (file?.kind === "absent") return null
    if (!file?.objectID) throw new Error("Missing captured source")
    const source = inventory.resolver.sourceIdentity(inventory.comparison, side, path)
    return { ...source, side }
  }
  const pairFor = (path: string) => {
    if (!pairsByPath.has(path)) {
      try {
        pairsByPath.set(path, {
          base: pin("base", oldPaths.get(path) ?? path),
          head: pin("head", path),
        })
      } catch {
        incomplete = true
        pairsByPath.set(path, undefined)
      }
    }
    return pairsByPath.get(path)
  }
  const files = changed.slice(0, LIMIT).flatMap((path) => pairFor(path) ?? [])
  const pairedTests = findPairs(changed, pairFor, canonical, inventory)
  return {
    files,
    pairedTests: pairedTests.slice(0, LIMIT),
    incomplete: incomplete || changed.length > LIMIT || pairedTests.length > LIMIT,
  }
}
