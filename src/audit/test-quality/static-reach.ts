import { readFile } from "node:fs/promises"
import { dirname, join, normalize } from "node:path"

/**
 * Static reach: which test files import a source file directly, by a relative specifier. It is a
 * reading of import text, not execution; a test can reach a file through another module without
 * appearing here, and an import does not mean a test exercises the mutated code. Measured
 * coverage (the instrumented baseline's hits) and mutation outcomes are reported separately.
 */
const TEST_FILE = /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$/
const SOURCE_FILE = /\.[cm]?[jt]sx?$/
const SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(["'])(\.{1,2}\/[^"']+)\1/g

export function isTestFile(path: string): boolean {
  return SOURCE_FILE.test(path) && TEST_FILE.test(path)
}

const stem = (path: string) => path.replace(/\.[cm]?[jt]sx?$/, "").replace(/\/index$/, "")

export async function staticReach(
  root: string,
  tracked: readonly string[],
  sources: readonly string[],
): Promise<Map<string, string[]>> {
  const wanted = new Map(sources.map((path) => [stem(path), path]))
  const reach = new Map<string, string[]>(sources.map((path) => [path, []]))
  for (const test of tracked.filter(isTestFile)) {
    const text = await readFile(join(root, test), "utf8").catch(() => "")
    const seen = new Set<string>()
    for (const match of text.matchAll(SPECIFIER)) {
      const target = stem(normalize(join(dirname(test), match[2]!)))
      const source = wanted.get(target)
      if (source && !seen.has(source)) {
        seen.add(source)
        reach.get(source)!.push(test)
      }
    }
  }
  return reach
}
