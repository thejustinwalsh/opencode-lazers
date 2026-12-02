import type { TaskRepository } from "../storage.ts"
import type { SourceDefinition } from "../context/repo-map.ts"
import { activeProfile } from "../projects/profile-store.ts"
import { buildPackage, DEFAULT_MAX_CRAP, notChecked } from "./audit-findings.ts"
import type { FallowPackage, FallowReviewOutput } from "./contract.ts"
import { staleSuppressionsIntroduced, withExtraFindings } from "./suppression-flow.ts"
import type { FallowFinding } from "./contract.ts"
import { parseEngineAudit, type EngineAudit } from "./engine-audit.ts"
import type { FallowAnalyzer } from "./analyzer.ts"
import { defaultFallowAnalyzer } from "./wasm-analyzer.ts"
import {
  cleanupResolvedFallowConfig,
  resolveFallowConfig,
  thresholdsFrom,
  type ResolvedFallowConfig,
} from "./config.ts"
import { addedRangesForFiles, changedAuditFiles, materialiseBaseArchive } from "./review-git.ts"

/** The typed review result: status, and the one `FallowPackage` of the audit (see contract.ts). */
export type FallowReviewResult = FallowReviewOutput

export type FallowReviewInput = {
  /** The checkout holding the candidate: its working tree is what is audited. */
  workspace: string
  baseCommit: string
  /** The candidate's commit. The audit reads the workspace, which holds exactly this tree. */
  artifact: string
  repository: TaskRepository
  analyzer?: FallowAnalyzer
  signal?: AbortSignal
  /** Which changes matter; defaults to the active profile's `source`, else today's filter. */
  source?: SourceDefinition
}

function maxCrapFrom(config: object | null): number {
  const health = (config as { health?: Record<string, unknown> } | null)?.health
  return typeof health?.maxCrap === "number" ? health.maxCrap : DEFAULT_MAX_CRAP
}

async function auditReport(
  input: FallowReviewInput,
  analyzer: FallowAnalyzer,
  resolved: ResolvedFallowConfig,
  timeoutMs: number | null | undefined,
): Promise<{ report: EngineAudit; stale: FallowFinding[] }> {
  const base = await materialiseBaseArchive(input.workspace, input.baseCommit)
  try {
    const raw = await analyzer.audit({
      root: input.workspace,
      configPath: resolved.configPath,
      base: input.baseCommit,
      baseRoot: base.directory,
      signal: input.signal,
      timeoutMs,
      priority: "verification",
      // Seed the candidate from the project and reuse its cache for the base tree.
      cacheSeed: input.repository.projectDirectory,
      cachePublish: input.repository.projectDirectory,
    })
    const report = parseEngineAudit(raw)
    const stale = report.summary.dead_code_skipped
      ? []
      : await staleSuppressionsIntroduced({
          analyzer,
          workspace: input.workspace,
          base: input.baseCommit,
          configPath: resolved.configPath,
          cacheSeed: input.repository.projectDirectory,
          signal: input.signal,
          timeoutMs,
          priority: "verification",
        })
    return { report, stale }
  } finally {
    await base.cleanup()
  }
}

function configOf(resolved: ResolvedFallowConfig): FallowPackage["config"] {
  return {
    source: resolved.source,
    ...(resolved.sha256 ? { sha256: resolved.sha256 } : {}),
    classesNotChecked: [],
  }
}

/** A change that touches no file the audit reads: nothing to compare. */
function untouchedPackage(resolved: ResolvedFallowConfig, base: string): FallowPackage {
  return {
    verdict: "pass",
    base,
    config: configOf(resolved),
    thresholds: thresholdsFrom(resolved.config),
    findings: [],
    summary: { errors: 0, warnings: 0, inherited: 0 },
    timings: { elapsedMs: 0 },
  }
}

/**
 * The per-pull-request check of Fallow, `fallow audit`, on a candidate against its base commit.
 * The engine runs the audit itself, in the WebAssembly module: changed files only, the dead code,
 * complexity, duplication and diff-risk analyses, each finding attributed introduced, worsened or
 * inherited against the base tree. The result is one validated `FallowPackage`. Any analyzer, git
 * or schema error is reported as `unavailable`, never thrown.
 */
export async function fallowReview(input: FallowReviewInput): Promise<FallowReviewResult> {
  const analyzer = input.analyzer ?? defaultFallowAnalyzer
  let resolved: ResolvedFallowConfig | undefined
  try {
    resolved = await resolveFallowConfig({
      directory: input.workspace,
      baseCommit: input.baseCommit,
      repository: input.repository,
    })
    const profile = activeProfile(input.repository, input.repository.projectDirectory)?.profile
    const source = input.source ?? profile?.source
    const changed = await changedAuditFiles(input.workspace, input.baseCommit, source)
    if (changed.length === 0)
      return { status: "clean", package: untouchedPackage(resolved, input.baseCommit) }
    const [{ report, stale }, added] = await Promise.all([
      auditReport(input, analyzer, resolved, profile?.fallowTimeoutMs),
      addedRangesForFiles(input.workspace, input.baseCommit, changed),
    ])
    const config = configOf(resolved)
    config.classesNotChecked.push(...notChecked(report))
    const built = buildPackage(report, {
      thresholds: thresholdsFrom(resolved.config),
      maxCrap: maxCrapFrom(resolved.config),
      changed: new Set(changed),
      added,
      config,
    })
    const pkg = withExtraFindings(built, stale)
    return {
      status: pkg.summary.errors + pkg.summary.warnings === 0 ? "clean" : "findings",
      package: pkg,
    }
  } catch (error) {
    return { status: "unavailable", reason: error instanceof Error ? error.message : String(error) }
  } finally {
    if (resolved) await cleanupResolvedFallowConfig(resolved)
  }
}
