import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { analyzeCcccComparison, CCCC_TOOL, CCCC_VERSION } from "opencode-lazers/code-review/cccc"
import {
  GITLEAKS_TOOL,
  GITLEAKS_VERSION,
  scanGitleaksComparison,
} from "opencode-lazers/code-review/gitleaks"
import { analyzeDuplicationComparison, JSCPD_TOOL } from "opencode-lazers/code-review/jscpd"
import {
  createStructuralDiffService,
  DIFFTASTIC_VERSION,
} from "opencode-lazers/code-review/structural"
import {
  deriveChangedSections,
  parseSymbolSource,
  SYMBOL_PRODUCER_VERSION,
} from "opencode-lazers/code-review/symbols"
import {
  analyzeTypeScriptSurfaceComparison,
  TYPESCRIPT_SURFACE_TOOL,
  TYPESCRIPT_SURFACE_VERSION,
  type TypeScriptSurfaceReader,
} from "opencode-lazers/code-review/typescript-surface"

export const installedSmokePath = fileURLToPath(import.meta.url)

function requireAnalysis(condition: unknown, producer: string): asserts condition {
  if (!condition) throw new Error(`Installed ${producer} analysis failed`)
}

async function checkStructural(): Promise<void> {
  const result = await createStructuralDiffService().compare({
    identity: { comparisonID: "installed-structural", sourceID: "fixture-v1" },
    request: {
      path: "src/value.ts",
      base: "export const value = 1\n",
      head: "export const value = 2\n",
    },
  })
  requireAnalysis(DIFFTASTIC_VERSION === "0.71.0", "structural")
  requireAnalysis(result !== undefined, "structural")
  requireAnalysis(result.diff.engineVersion === DIFFTASTIC_VERSION, "structural")
  requireAnalysis(result.diff.engine === "difftastic", "structural")
  requireAnalysis(result.diff.status === "changed", "structural")
  requireAnalysis(result.diff.degraded === undefined, "structural")
}

async function checkSymbols(): Promise<void> {
  const fixtures = [
    {
      path: "src/value.ts",
      source: "export function value(input: number): number { return input + 1 }\n",
      head: "export function value(input: number): number { return input + 2 }\n",
      name: "value",
    },
    {
      path: "src/view.tsx",
      source: "export function View() { return <main /> }\n",
      head: "export function View() { return <section /> }\n",
      name: "View",
    },
    {
      path: "src/value.js",
      source: "export function value(input) { return input + 1 }\n",
      head: "export function value(input) { return input + 2 }\n",
      name: "value",
    },
    {
      path: "src/value.rs",
      source: "pub fn value(input: i32) -> i32 { input + 1 }\n",
      head: "pub fn value(input: i32) -> i32 { input + 2 }\n",
      name: "value",
    },
    {
      path: "src/value.py",
      source: "def value(input: int) -> int:\n    return input + 1\n",
      head: "def value(input: int) -> int:\n    return input + 2\n",
      name: "value",
    },
  ] as const
  const structural = createStructuralDiffService()
  const parsed = await Promise.all(
    fixtures.map((fixture, index) => probeSymbols(fixture, index, structural)),
  )
  requireAnalysis(SYMBOL_PRODUCER_VERSION.includes("web-tree-sitter@0.27.1"), "symbols")
  for (const { fixture, baseIndex, sections, diff } of parsed) {
    const result = baseIndex
    requireAnalysis(result.state === "parsed", `${fixture.path} symbols`)
    requireAnalysis(
      result.facts.some((fact) => fact.symbol.name === fixture.name),
      `${fixture.path} declaration`,
    )
    requireAnalysis(diff.engine === "difftastic", `${fixture.path} sections diff`)
    const changed = sections.find(
      (section) => section.kind === "symbol" && section.name === fixture.name,
    )
    requireAnalysis(
      changed?.kind === "symbol" &&
        changed.change === "body" &&
        changed.basePath === fixture.path &&
        changed.headPath === fixture.path &&
        changed.baseRange !== null &&
        changed.headRange !== null,
      `${fixture.path} changed symbol section`,
    )
  }
}

async function checkTypeScriptSurface(): Promise<void> {
  const baseFiles: Record<string, string> = {
    "packages/demo/package.json": JSON.stringify({
      name: "@installed/demo",
      exports: { ".": "./src/index.ts" },
    }),
    "packages/demo/src/index.ts": "export function value(input: number): number { return input }\n",
  }
  const headFiles: Record<string, string> = {
    "packages/demo/package.json": JSON.stringify({
      name: "@installed/demo",
      exports: { ".": "./src/index.ts" },
    }),
    "packages/demo/src/index.ts": "export function value(input: string): string { return input }\n",
  }
  const files = { base: baseFiles, head: headFiles }
  const comparisonID = "installed-typescript-surface"
  const reader: TypeScriptSurfaceReader = {
    async readComparison() {
      return {
        comparisonID,
        baseRevision: "installed-base",
        headRevision: "installed-head",
      }
    },
    async readInventory(id, side) {
      return {
        comparisonID: id,
        side,
        revision: side === "base" ? "installed-base" : "installed-head",
        complete: true,
        files: Object.keys(files[side]).map((path) => ({
          path,
          kind: path.endsWith("/package.json") ? ("package" as const) : ("source" as const),
        })),
      }
    },
    async readText(id, side, path) {
      const text = files[side][path]
      return text === undefined
        ? undefined
        : {
            comparisonID: id,
            side,
            revision: side === "base" ? "installed-base" : "installed-head",
            path,
            text,
          }
    },
  }
  const result = await analyzeTypeScriptSurfaceComparison(reader)
  requireAnalysis(
    TYPESCRIPT_SURFACE_TOOL.version === TYPESCRIPT_SURFACE_VERSION,
    "TypeScript surface",
  )
  requireAnalysis(result.tool.name === "tree-sitter-typescript", "TypeScript surface")
  requireAnalysis(result.status === "complete", "TypeScript surface")
  requireAnalysis(
    result.exports.some(
      (fact) =>
        fact.change === "declaration-shape-changed" &&
        fact.rule === "tree-sitter-declaration-shape" &&
        fact.name === "value" &&
        fact.pin.path === "packages/demo/src/index.ts" &&
        fact.pin.side === "head",
    ),
    "TypeScript surface syntax fact",
  )
  requireAnalysis(!("diagnostics" in result) && !("callers" in result), "TypeScript surface scope")
  requireAnalysis(!JSON.stringify(result).includes("input: number"), "TypeScript surface privacy")
  await checkTypeScriptPackageManifest()
}

async function checkTypeScriptPackageManifest(): Promise<void> {
  const entryPath = fileURLToPath(
    import.meta.resolve("opencode-lazers/code-review/typescript-surface"),
  )
  const packageRoot = dirname(dirname(entryPath))
  const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as {
    exports: Record<string, unknown>
    dependencies: Record<string, string>
  }
  const typescriptEntries = Object.keys(manifest.exports).filter((name) =>
    name.includes("typescript"),
  )
  requireAnalysis(
    typescriptEntries.length === 1 && typescriptEntries[0] === "./code-review/typescript-surface",
    "TypeScript surface package exports",
  )
  requireAnalysis(
    manifest.dependencies["typescript-ls"] === undefined,
    "TypeScript surface runtime dependencies",
  )
}

async function probeSymbols(
  fixture: {
    path: string
    source: string
    head: string
    name: string
  },
  index: number,
  structural: ReturnType<typeof createStructuralDiffService>,
) {
  const baseIdentity = (index * 2 + 1).toString(16).padStart(64, "0")
  const headIdentity = (index * 2 + 2).toString(16).padStart(64, "0")
  const [baseIndex, headIndex, diff] = await Promise.all([
    parseSymbolSource(fixture.path, fixture.source, baseIdentity, new AbortController().signal),
    parseSymbolSource(fixture.path, fixture.head, headIdentity, new AbortController().signal),
    structural.compare({
      identity: {
        comparisonID: `installed-symbol-${index}`,
        sourceID: `fixture-${index}`,
      },
      request: { path: fixture.path, base: fixture.source, head: fixture.head },
    }),
  ])
  requireAnalysis(diff !== undefined && diff.diff.engine === "difftastic", "symbol sections diff")
  const sections = deriveChangedSections({
    sectionsID: (index + 20).toString(16).repeat(64).slice(0, 64),
    producerVersion: SYMBOL_PRODUCER_VERSION,
    diff: diff.diff,
    base: { path: fixture.path, text: fixture.source, facts: baseIndex.facts },
    head: { path: fixture.path, text: fixture.head, facts: headIndex.facts },
  })
  return { fixture, baseIndex, headIndex, sections, diff: diff.diff }
}

async function checkCccc(): Promise<void> {
  const base = [
    "interface Order { total: number; country: string; express: boolean }",
    "function shippingCost(order: Order): number {",
    "  if (order.total >= 100) return 0",
    "  return order.express ? 12 : 5",
    "}",
    "",
  ].join("\n")
  const head = [
    "interface Order { total: number; country: string; express: boolean }",
    "function shippingCost(order: Order): number {",
    "  if (order.total >= 100 && !order.express) return 0",
    "  let cost = 5",
    '  if (order.country === "NL" || order.country === "BE") {',
    "    cost = order.total > 10 ? 9 : 5",
    '  } else if (order.country === "US") {',
    "    if (order.total > 20) cost = 40",
    "    else if (order.total > 5) cost = 25",
    "    else cost = 15",
    "  } else {",
    "    for (const limit of [1, 5, 10, 20]) {",
    "      if (order.total > limit) cost += 6",
    "    }",
    "  }",
    "  if (order.express) {",
    '    cost = order.country === "NL" ? cost + 7 : cost * 2',
    "  }",
    "  return cost",
    "}",
    "",
  ].join("\n")
  const comparisonID = "installed-cccc"
  const path = "src/shipping.ts"
  const result = await analyzeCcccComparison(
    {
      readComparison: async () => ({
        comparisonID,
        baseRevision: "base",
        headRevision: "head",
        changedFiles: [{ path, status: "modified", changedLines: [3, 4, 5, 6, 7, 8, 9, 10] }],
      }),
      readSource: async (_id, side) => (side === "base" ? base : head),
    },
    comparisonID,
    {
      settings: {
        timeoutMs: 120_000,
        complexity: { cyclomatic: 50, cognitive: 30, primaryDelta: 0 },
      },
    },
  )
  requireAnalysis(result.tool.name === CCCC_TOOL, "cccc")
  requireAnalysis(result.tool.version === CCCC_VERSION && CCCC_VERSION === "1.7.0", "cccc")
  requireAnalysis(result.status === "complete", "cccc")
  requireAnalysis(
    result.reports.some((report) => report.side === "head" && report.cyclomatic > 0),
    "cccc",
  )
  requireAnalysis(result.summary.functionsIncreased > 0, "cccc")
}

function duplicationSource(): string {
  const slots = Array.from(
    { length: 14 },
    (_, index) => `  const slot${index} = values[${index}] ?? ${index}`,
  )
  const values = Array.from({ length: 14 }, (_, index) => `slot${index}`).join(", ")
  return [
    "export function measure(values: number[]): number {",
    "  const scaled = values.map((item) => item * 2 + 1)",
    "  const selected = scaled.filter((item) => item >= 0)",
    ...slots,
    "  const total = selected.reduce((sum, item) => sum + item, 0)",
    `  return total + ${values}`,
    "}",
    "",
  ].join("\n")
}

async function checkJscpd(): Promise<void> {
  const source = duplicationSource()
  const copies = [
    { path: "src/existing-a.ts", format: "typescript", source },
    { path: "src/existing-b.ts", format: "typescript", source },
  ]
  const added = { path: "src/added-copy.ts", format: "typescript", source }
  const result = await analyzeDuplicationComparison({
    comparisonID: "installed-jscpd",
    base: { files: copies, complete: true, ignoreFiles: [], ignoreFilesComplete: true },
    head: {
      files: [...copies, added],
      complete: true,
      ignoreFiles: [],
      ignoreFilesComplete: true,
    },
    changedLines: [{ path: added.path, startLine: 1, endLine: source.split("\n").length }],
  })
  requireAnalysis(result.tool.name === JSCPD_TOOL.name, "jscpd")
  requireAnalysis(
    result.tool.version === JSCPD_TOOL.version && JSCPD_TOOL.version === "5.4.0",
    "jscpd",
  )
  requireAnalysis(result.status === "complete", "jscpd")
  requireAnalysis(result.findings.length > 0, "jscpd")
  requireAnalysis(!JSON.stringify(result).includes(source), "jscpd")
}

async function checkGitleaks(): Promise<void> {
  const secret = ["AKIA", "QYLPMN5H", "HHFPZAM2"].join("")
  const sources = {
    "src/config.ts": `export const region = "eu";\nconst key = "${secret}";\n`,
  }
  const result = await scanGitleaksComparison({
    comparisonID: "installed-gitleaks",
    baseRevision: "base",
    headRevision: "head",
    changedFiles: [{ path: "src/config.ts", status: "modified" }],
    changedLines: {
      status: "complete",
      ranges: [{ path: "src/config.ts", ranges: [{ startLine: 2, endLine: 2 }] }],
    },
    read: async (side, path) => {
      if (path !== "src/config.ts") return { status: "absent" }
      return {
        status: "present",
        content: side === "base" ? 'export const region = "eu";\n' : sources[path],
      }
    },
  })
  requireAnalysis(result.tool.id === GITLEAKS_TOOL, "gitleaks")
  requireAnalysis(
    result.tool.version === GITLEAKS_VERSION && GITLEAKS_VERSION === "8.30.1",
    "gitleaks",
  )
  requireAnalysis(result.status === "complete", "gitleaks")
  requireAnalysis(
    result.findings.some((finding) => finding.kind === "secret.introduced"),
    "gitleaks",
  )
  requireAnalysis(!JSON.stringify(result).includes(secret), "gitleaks")
  requireAnalysis(!JSON.stringify(result).includes("const key"), "gitleaks")
}

export async function runInstalledSmoke(): Promise<void> {
  await checkStructural()
  await checkSymbols()
  await checkTypeScriptSurface()
  await checkCccc()
  await checkJscpd()
  await checkGitleaks()
}
