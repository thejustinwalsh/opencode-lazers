import type { FindingProviderState, ReviewFinding } from "./contract.ts"
import { changedFiles, type FindingInventory } from "./inventory.ts"
import { analyzeCcccComparison, CCCC_TOOL, CCCC_VERSION } from "../providers/cccc/index.ts"
import { JSCPD_TOOL, analyzeDuplicationComparison } from "../providers/jscpd/index.ts"
import {
  scanGitleaksComparison,
  GITLEAKS_TOOL,
  GITLEAKS_VERSION,
} from "../providers/gitleaks/index.ts"
import type { JscpdSideInventory } from "../providers/jscpd/contract.ts"
import { isConfidentialSourcePath } from "../comparisons/git.ts"
import { fingerprint } from "../../identity.ts"
import { redactReviewText } from "../discussions/privacy.ts"
import { capturedDuplicationConfig } from "./duplication-config.ts"
import {
  analyzeTypeScriptSurfaceComparison,
  TYPESCRIPT_SURFACE_TOOL,
} from "../providers/typescript/index.ts"
import { analyzeTestCommentFacts } from "../providers/test-comment/provider.ts"
import {
  TEST_COMMENT_TOOL,
  TEST_COMMENT_PROVIDER_VERSION,
  type TestCommentSourceIdentity,
  type TestCommentSourcePair,
} from "../providers/test-comment/contract.ts"

type Draft = Omit<ReviewFinding, "provider" | "version" | "id">
export type FindingBatch = {
  state: FindingProviderState["state"]
  reason?: string
  findings?: readonly Draft[]
}
export type FindingProvider = {
  provider: string
  version: string
  read(inventory: FindingInventory, signal: AbortSignal): Promise<FindingBatch> | FindingBatch
}

export function findingOf(provider: FindingProvider, draft: Draft): ReviewFinding {
  const fact = { provider: provider.provider, version: provider.version, ...draft }
  return { ...fact, id: fingerprint(fact) }
}

const cccc: FindingProvider = {
  provider: CCCC_TOOL,
  version: CCCC_VERSION,
  async read(inventory, signal) {
    const { files, changedLines, complete } = changedFiles(inventory)
    const { comparisonID, baseRevision, headRevision } = inventory.comparison.identity
    const lines = new Map<string, number[]>()
    let lineLimit = false
    for (const { path, startLine, endLine } of changedLines) {
      const list = lines.get(path) ?? []
      lines.set(path, list)
      for (let line = startLine; line <= endLine; line++) {
        if (list.length === 4096) {
          lineLimit = true
          break
        }
        list.push(line)
      }
    }
    const read = inventory.reader()
    const report = await analyzeCcccComparison(
      {
        readComparison: async () => ({
          comparisonID,
          baseRevision: baseRevision!,
          headRevision: headRevision!,
          changedFiles: files.map((file) => ({
            ...file,
            changedLines: lines.get(file.path) ?? [],
          })),
        }),
        readSource: async (_id, side, path, signal) => {
          const source = await read(side, path, signal)
          return source.status === "present" ? source.content : undefined
        },
      },
      comparisonID,
      { signal },
    )
    const findings = report.findings.flatMap((fact): Draft[] => {
      const location = inventory.location(
        "head",
        fact.location.path,
        fact.location.line,
        fact.location.endLine,
      )
      const base = inventory.location("base", fact.base.path, fact.base.line, fact.base.endLine)
      return location && base
        ? [
            {
              rule: "complexity.increased",
              severity: fact.severity,
              provenance: "measurement",
              summary: `Complexity increased: cyclomatic ${fact.cyclomatic.base} → ${fact.cyclomatic.head}; cognitive ${fact.cognitive.base} → ${fact.cognitive.head}.`,
              location,
              related: [base],
            },
          ]
        : []
    })
    if (report.status === "failed") return { state: "unavailable", reason: report.failure?.code }
    const partial = !complete || lineLimit || report.status === "degraded"
    return {
      state: partial ? "partial" : "complete",
      reason: partial ? "incomplete-coverage" : undefined,
      findings,
    }
  },
}

async function duplicationSide(
  inventory: FindingInventory,
  side: "base" | "head",
  read: ReturnType<FindingInventory["reader"]>,
  signal: AbortSignal,
): Promise<JscpdSideInventory> {
  const selected = inventory.paths(side, false)
  let complete = selected.complete
  let ignoreFilesComplete = selected.complete
  const files: JscpdSideInventory["files"][number][] = []
  const ignoreFiles: JscpdSideInventory["ignoreFiles"][number][] = []
  const configSource = await read(side, ".jscpd.json", signal)
  const config =
    configSource.status === "present" ? capturedDuplicationConfig(configSource.content) : undefined
  for (const path of selected.paths) {
    const file = inventory.file(side, path)
    if (!file?.objectID || file.kind === "binary" || path === ".jscpd.json") continue
    const isIgnore = /(?:^|\/)\.(?:gitignore|ignore)$/.test(path)
    const source = isConfidentialSourcePath(path)
      ? { status: "unavailable" as const }
      : await read(side, path, signal)
    if (source.status !== "present") {
      complete = false
      if (isIgnore) ignoreFilesComplete = false
    } else if (isIgnore) {
      ignoreFiles.push({ path, contents: source.content })
    } else {
      files.push({ path, source: source.content })
    }
  }
  // Do not substitute default settings for a captured but unsupported configuration.
  return {
    files,
    complete,
    ignoreFiles,
    ignoreFilesComplete,
    config,
    unsupportedConfig: configSource.status !== "absent" && !config ? ["captured-config"] : [],
  }
}

const jscpd: FindingProvider = {
  provider: JSCPD_TOOL.name,
  version: JSCPD_TOOL.version,
  async read(inventory, signal) {
    const { changedLines, complete } = changedFiles(inventory)
    const read = inventory.reader()
    const base = await duplicationSide(inventory, "base", read, signal)
    const head = await duplicationSide(inventory, "head", read, signal)
    if (base.unsupportedConfig?.length || head.unsupportedConfig?.length)
      return { state: "unavailable", reason: "captured-config-unsupported" }
    const result = await analyzeDuplicationComparison(
      {
        comparisonID: inventory.comparison.identity.comparisonID,
        base,
        head,
        changedLines,
      },
      { signal },
    )
    if (result.status === "unavailable")
      return { state: "unavailable", reason: result.failure.code }
    if (result.status === "disabled") return { state: "unavailable", reason: "disabled" }
    const partial = !complete || result.status === "partial"
    const byPath = Map.groupBy(changedLines, (range) => range.path)
    return {
      state: partial ? "partial" : "complete",
      reason: partial ? "incomplete-coverage" : undefined,
      findings: result.findings.flatMap((fact): Draft[] => {
        const primary = fact.instances.find((instance) =>
          byPath
            .get(instance.path)
            ?.some(
              (range) => range.startLine <= instance.endLine && instance.startLine <= range.endLine,
            ),
        )
        if (!primary) return []
        const location = inventory.location(
          "head",
          primary.path,
          primary.startLine,
          primary.endLine,
        )
        if (!location) return []
        return [
          {
            rule: `duplication.${fact.detector}`,
            severity: fact.severity,
            provenance: fact.provenance === "exact" ? "measurement" : "heuristic",
            summary: `Duplicated block: ${fact.lines} lines, ${fact.tokens} tokens (${fact.detectors.join(", ")}).`,
            location,
            related: fact.instances
              .filter((entry) => entry !== primary)
              .slice(0, 16)
              .flatMap(
                (entry) =>
                  inventory.location("head", entry.path, entry.startLine, entry.endLine) ?? [],
              ),
          },
        ]
      }),
    }
  },
}

const gitleaks: FindingProvider = {
  provider: GITLEAKS_TOOL,
  version: GITLEAKS_VERSION,
  async read(inventory, signal) {
    const { files, changedLines, complete } = changedFiles(inventory)
    const { comparisonID, baseRevision, headRevision } = inventory.comparison.identity
    const result = await scanGitleaksComparison(
      {
        comparisonID,
        baseRevision: baseRevision!,
        headRevision: headRevision!,
        changedFiles: files,
        changedLines: {
          status: complete ? "complete" : "unavailable",
          ranges: [...Map.groupBy(changedLines, (entry) => entry.path)].map(([path, ranges]) => ({
            path,
            ranges: ranges.map(({ startLine, endLine }) => ({ startLine, endLine })),
          })),
        },
        read: inventory.reader(),
      },
      undefined,
      undefined,
      signal,
    )
    if (result.status !== "complete" && result.status !== "degraded")
      return { state: "unavailable", reason: result.failure?.code ?? result.status }
    const findings: Draft[] = []
    const add = (
      fact:
        | (typeof result.findings)[number]
        | (typeof result.unclassified)[number]
        | (typeof result.inlineAllow)[number]
        | NonNullable<typeof result.allowlistChange>,
      rule: string,
      summary: string,
    ) => {
      const { side, path, range } = fact.location
      const location = inventory.location(side, path, range?.startLine, range?.endLine)
      if (!location) return
      findings.push({
        // Use only sanitized detector rule metadata, never descriptions, evidence or excerpts.
        rule:
          /^[a-z][a-z0-9._-]{0,95}$/i.test(rule) && redactReviewText(rule) === rule
            ? rule
            : "secret.custom-rule",
        severity: "severity" in fact ? fact.severity : "unknown",
        provenance: "heuristic",
        summary,
        location,
        related: [],
      })
    }
    for (const fact of result.findings) add(fact, fact.rule, "Potential secret introduced.")
    for (const fact of result.unclassified)
      add(fact, fact.rule, "Potential secret; baseline coverage is incomplete.")
    for (const fact of result.inlineAllow) add(fact, fact.kind, "Inline secret-scanning exception.")
    if (result.allowlistChange)
      add(result.allowlistChange, result.allowlistChange.kind, "Secret-scanning allowlist changed.")
    const partial = !complete || result.status === "degraded"
    return {
      state: partial ? "partial" : "complete",
      reason: partial ? "incomplete-coverage" : undefined,
      findings,
    }
  },
}

const typescriptSurface: FindingProvider = {
  provider: TYPESCRIPT_SURFACE_TOOL.name,
  version: TYPESCRIPT_SURFACE_TOOL.version,
  async read(inventory, signal) {
    const { comparisonID, baseRevision, headRevision } = inventory.comparison.identity
    const read = inventory.reader()
    const paths = {
      base: inventory.paths("base", false),
      head: inventory.paths("head", false),
    }
    const semanticInput = (path: string) =>
      path === "package.json" || path.endsWith("/package.json") || /\.(?:[cm]?[jt]sx?)$/i.test(path)
    const validIdentity = (id: string, side: "base" | "head", revision: string) =>
      id === comparisonID &&
      Boolean(revision) &&
      (side === "base" ? revision === baseRevision : revision === headRevision)
    const result = await analyzeTypeScriptSurfaceComparison(
      {
        readComparison: async () =>
          baseRevision && headRevision ? { comparisonID, baseRevision, headRevision } : undefined,
        readInventory: async (id, side) => ({
          comparisonID: validIdentity(id, side, side === "base" ? baseRevision! : headRevision!)
            ? id
            : "",
          side,
          revision: side === "base" ? baseRevision! : headRevision!,
          complete:
            paths[side].complete &&
            paths[side].paths.filter(semanticInput).every((path) => {
              const file = inventory.file(side, path)
              return Boolean(
                file && (file.kind === "absent" || (file.objectID && file.kind !== "binary")),
              )
            }),
          files: paths[side].paths.filter(semanticInput).flatMap((path) => {
            const file = inventory.file(side, path)
            if (file?.kind === "absent") return []
            return [
              {
                path,
                kind:
                  path === "package.json" || path.endsWith("/package.json")
                    ? ("package" as const)
                    : ("source" as const),
              },
            ]
          }),
        }),
        readText: async (id, side, path, readSignal) => {
          const revision = side === "base" ? baseRevision! : headRevision!
          if (!validIdentity(id, side, revision)) return undefined
          const source = await read(side, path, readSignal)
          return source.status === "present"
            ? {
                comparisonID: id,
                side,
                revision: side === "base" ? baseRevision! : headRevision!,
                path,
                text: source.content,
              }
            : undefined
        },
      },
      { signal },
    )
    if (result.status === "unavailable")
      return { state: "unavailable", reason: "analysis-unavailable" }
    let incompletePins = false
    return {
      state: result.status,
      reason: result.status === "partial" ? "incomplete-coverage" : undefined,
      findings: result.exports.flatMap((fact): Draft[] => {
        const endLine = (range: typeof fact.pin.range) =>
          range ? Math.max(range.startLine, range.endLine - Number(range.endCol === 0)) : undefined
        const primary = inventory.location(
          fact.pin.side,
          fact.pin.path,
          fact.pin.range?.startLine,
          endLine(fact.pin.range),
        )
        const related = fact.related.map((pin) =>
          inventory.location(pin.side, pin.path, pin.range?.startLine, endLine(pin.range)),
        )
        if (!primary || related.some((location) => !location)) {
          incompletePins = true
          return []
        }
        return [
          {
            rule: `typescript.${fact.change}`,
            severity: "warning",
            provenance: fact.provenance === "tree-sitter" ? "syntax" : "heuristic",
            summary:
              fact.change === "declaration-shape-changed"
                ? "Exported declaration syntax changed."
                : fact.change === "export-added"
                  ? "An exported declaration was added."
                  : fact.change === "export-removed"
                    ? "An exported declaration was removed."
                    : fact.change === "entry-added"
                      ? "A package entry was added."
                      : "A package entry was removed.",
            location: primary,
            related: related.filter((location): location is NonNullable<typeof location> =>
              Boolean(location),
            ),
          },
        ]
      }),
      ...(incompletePins ? { state: "partial" as const, reason: "incomplete-coverage" } : {}),
    }
  },
}

type TestCommentSelection = {
  files: TestCommentSourcePair[]
  pairedTests: Array<{ source: TestCommentSourcePair; test: TestCommentSourcePair }>
  changedInventoryComplete: boolean
  omittedCandidates: boolean
}

const SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?)$/
const TEST_DIRECTORY = /(?:^|\/)(?:test|tests|__tests__)\//

function selectTestCommentCandidates(inventory: FindingInventory): TestCommentSelection {
  const changedBase = inventory.paths("base", true)
  const changedHead = inventory.paths("head", true)
  const changedPaths = [...new Set([...changedBase.paths, ...changedHead.paths])].sort()
  const isTestPath = (path: string) =>
    SOURCE_EXTENSION.test(path) &&
    (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) || TEST_DIRECTORY.test(path))
  const isSourcePath = (path: string) => SOURCE_EXTENSION.test(path) && !isTestPath(path)
  const changedSources = changedPaths.filter(isSourcePath)
  const changedTests = changedPaths.filter(isTestPath)
  const exists = (side: "base" | "head", path: string) => {
    const file = inventory.file(side, path)
    return Boolean(file?.objectID && file.kind !== "absent")
  }
  const identity = (side: "base" | "head", path: string): TestCommentSourceIdentity | null => {
    if (!exists(side, path)) return null
    try {
      return inventory.resolver.sourceIdentity(
        inventory.comparison,
        side,
        path,
      ) as TestCommentSourceIdentity
    } catch {
      return null
    }
  }
  const pairFor = (path: string): TestCommentSourcePair => ({
    base: identity("base", path),
    head: identity("head", path),
  })
  const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
  const sourceStem = (path: string) => path.replace(/\.[cm]?[jt]sx?$/, "")
  const testCounterparts = (path: string) => {
    const stem = sourceStem(path)
    const dirs = [
      stem,
      stem.replace(/(^|\/)src\//, "$1test/"),
      stem.replace(/(^|\/)src\//, "$1tests/"),
    ]
    return [
      ...new Set(
        dirs.flatMap((basePath) =>
          [".test", ".spec"].flatMap((suffix) =>
            extensions.map((extension) => `${basePath}${suffix}${extension}`),
          ),
        ),
      ),
    ]
  }
  const sourceCounterparts = (path: string) => {
    const stem = sourceStem(path).replace(/\.(?:test|spec)$/, "")
    const dirs = [stem, stem.replace(/(^|\/)(?:test|tests|__tests__)\//, "$1src/")]
    return [
      ...new Set(
        dirs.flatMap((basePath) => extensions.map((extension) => `${basePath}${extension}`)),
      ),
    ]
  }
  const counterpart = (paths: readonly string[]) => {
    const matches = [...new Set(paths)].filter(
      (path) => exists("base", path) || exists("head", path),
    )
    return matches.length === 1 ? matches[0] : undefined
  }
  const pairSpecs = new Map<string, { source: string; test: string }>()
  for (const source of changedSources) {
    const test = counterpart(testCounterparts(source))
    if (test) pairSpecs.set(`${source}\n${test}`, { source, test })
  }
  for (const test of changedTests) {
    const source = counterpart(sourceCounterparts(test))
    if (source) pairSpecs.set(`${source}\n${test}`, { source, test })
  }
  const orderedSpecs = [...pairSpecs.values()].sort((left, right) =>
    `${left.source}\n${left.test}`.localeCompare(`${right.source}\n${right.test}`),
  )
  const candidateFiles = [
    ...new Set([...changedSources, ...changedTests, ...orderedSpecs.map(({ source }) => source)]),
  ].sort()
  return {
    files: candidateFiles.slice(0, 50).map(pairFor),
    pairedTests: orderedSpecs.slice(0, 50).map(({ source, test }) => ({
      source: pairFor(source),
      test: pairFor(test),
    })),
    changedInventoryComplete: changedBase.complete && changedHead.complete,
    omittedCandidates: candidateFiles.length > 50 || orderedSpecs.length > 50,
  }
}

async function readTestCommentFacts(
  inventory: FindingInventory,
  selection: TestCommentSelection,
  signal: AbortSignal,
): Promise<FindingBatch> {
  const { comparisonID } = inventory.comparison.identity
  if (!selection.files.length && !selection.pairedTests.length)
    return { state: "unavailable" as const, reason: "no-unambiguous-pairs" }
  const read = inventory.reader()
  const result = await analyzeTestCommentFacts(
    { comparisonID, files: selection.files, pairedTests: selection.pairedTests },
    {
      async read(request, readSignal) {
        if (request.source.comparisonID !== comparisonID) throw new Error("comparison mismatch")
        const source = await read(request.source.side, request.source.path, readSignal)
        if (source.status !== "present") throw new Error("captured source unavailable")
        return {
          source: request.source,
          range: {
            startLine: 1,
            endLine: Math.max(1, source.content.split(/\r\n|\r|\n/).length),
          },
          text: source.content,
          complete: true,
        }
      },
    },
    signal,
  )
  const projected = projectTestCommentFindings(inventory, result.facts)
  const partial =
    result.coverage.status !== "complete" ||
    projected.invalidPin ||
    !selection.changedInventoryComplete ||
    selection.omittedCandidates
  return {
    state: partial ? "partial" : "complete",
    reason: partial ? "incomplete-coverage" : undefined,
    findings: projected.findings,
  }
}

function projectTestCommentFindings(
  inventory: FindingInventory,
  facts: Awaited<ReturnType<typeof analyzeTestCommentFacts>>["facts"],
) {
  const findings: Draft[] = []
  let invalidPin = false
  for (const fact of facts) {
    const location = inventory.location(
      fact.subject.side,
      fact.subject.path,
      fact.subject.range.startLine,
      fact.subject.range.endLine,
    )
    const related = fact.related.map((pin) =>
      inventory.location(pin.side, pin.path, pin.range.startLine, pin.range.endLine),
    )
    if (!location || related.some((pin) => !pin)) {
      invalidPin = true
      continue
    }
    findings.push({
      rule: fact.kind === "comment-observation" ? `comment.${fact.rule}` : `test.${fact.rule}`,
      severity:
        fact.kind === "paired-test" && fact.data.status === "unchanged" ? "info" : "warning",
      provenance: "heuristic",
      summary:
        fact.kind === "paired-test"
          ? "A conventional test/source pair was observed."
          : fact.kind === "weakened-assertion"
            ? "A test assertion became less strict."
            : "A changed comment observation was detected.",
      location,
      related: related.filter((pin): pin is NonNullable<typeof pin> => Boolean(pin)),
    })
  }
  return { findings, invalidPin }
}

const testComment: FindingProvider = {
  provider: TEST_COMMENT_TOOL,
  version: `${TEST_COMMENT_TOOL}@${TEST_COMMENT_PROVIDER_VERSION}`,
  async read(inventory, signal) {
    const selection = selectTestCommentCandidates(inventory)
    return readTestCommentFacts(inventory, selection, signal)
  },
}

export const shippedFindingProviders: readonly FindingProvider[] = [
  cccc,
  jscpd,
  gitleaks,
  typescriptSurface,
  testComment,
]
