import { mkdir, readFile, realpath, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  checkResourcesSettled,
  gitAsync,
  runCheck,
  type RunnerCheckReceipt,
} from "../../runner/artifacts.ts"
import { checkSucceeded } from "../../runner/checks.ts"
import type { ProjectProfile } from "../../projects/profile.ts"
import type { ProofWorkspace } from "../../projects/profile-proof.ts"
import { checkRunProfile, runnableInstall } from "../../projects/profile-runtime.ts"
import type { ActiveProfile } from "../../projects/profile-store.ts"
import type { AuditActor, AuditHistory, AuditRun } from "../history.ts"
import { fallowMutate, type MutatedFile } from "../wasm-analyzer.ts"
import { HITS_ENV, MUTANT_ENV, ScopedSourceFiles, withRuntime } from "./instrumentation.ts"
import { failedTests, matrixRows, redundancyCandidates, type KilledTrial } from "./kill-matrix.ts"
import { staticReach } from "./static-reach.ts"

/**
 * The test-quality audit (design/auditor-tooling.md, step 3). In one owned native worktree at the
 * checkout's HEAD it installs as the profile does, runs the project's own verify command on the
 * original source (the baseline must pass), instruments the selected files with the bundled
 * WebAssembly mutator, runs the same command again to measure which mutants the tests reach, then
 * once per reached mutant with only that mutant active. Every outcome is stored in audit history
 * before the originals are restored and the worktree is removed, on success, failure or cancel.
 * Scores are advisory: they never gate a task, and an incomplete or failed run reports none.
 */
export type TestQualityInput = {
  requestID: string
  /** The checkout whose HEAD is audited; it is only read. */
  workspace: string
  /** Root-relative source files to mutate. */
  files: string[]
  /** 1-based inclusive line ranges per file; a file without ranges is mutated whole. */
  lines?: Record<string, Array<[number, number]>>
  operators?: string[]
  /** The profile verify entry to run; default the single entry whose id names tests. */
  checkID?: string
  /** Paths appended to the verify command, as a profile proof appends them. */
  testTargets?: string[]
  /** Most mutant trials to run; mutants beyond it are reported not run, and no score is given. */
  maxMutants?: number
  taskID?: string
  phase?: AuditRun["phase"]
  baselineRunID?: string
}

export type TestQualityDependencies = {
  workspace: ProofWorkspace
  /** The active project profile: its verify command, toolchains and proven installs. */
  profile: ActiveProfile
  /** The bundled module by default; tests inject failures. */
  mutate?: typeof fallowMutate
  /** The runner's `runCheck` by default; tests inject receipts the OS cannot produce on demand. */
  runCheck?: typeof runCheck
  /** Where receipts and hit files live while the run lasts (outside the worktree). */
  scratchDirectory: string
}

const DEFAULT_MAX_MUTANTS = 40
/** A trial's limit, from the measured instrumented baseline: a mutant that loops is a timeout. */
const trialLimit = (baselineMs: number) => Math.max(30_000, baselineMs * 3 + 10_000)
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
const tail = (text: string) => (text.length <= 2000 ? text : text.slice(-2000))

export function selectTestCheck(
  profile: Pick<ProjectProfile, "verify">,
  checkID: string | undefined,
): { id: string; command: string } {
  if (checkID) {
    const found = profile.verify.find((entry) => entry.id === checkID)
    if (!found) throw new Error(`No profile verify entry ${checkID}`)
    return found
  }
  const tests = profile.verify.filter((entry) => /test/i.test(entry.id))
  if (tests.length === 1) return tests[0]!
  throw new Error(
    `Name the profile verify entry that runs the tests (checkID); entries: ${profile.verify.map((e) => e.id).join(", ")}`,
  )
}

type Mutant = NonNullable<MutatedFile["mutants"]>[number] & { path: string }
type Outcome = "killed" | "survived" | "timeout" | "uncovered" | "not-run" | "incomplete"
type Classified = Mutant & {
  outcome: Outcome
  tests?: string[]
  reason?: string
  durationMs?: number
}

/** What a run learns that its cleanup and its final summaries depend on. */
type Settlement = {
  /** Commands whose processes were not proven gone (`checkResourcesSettled` false, or unknown). */
  unsettled: string[]
  /** Trial outcomes, stored only after cleanup so their summaries reflect it. */
  results?: Results
}

type Results = {
  mutants: readonly Mutant[]
  skipped: Array<{ path: string; reason: string }>
  covered: { status: "measured" | "unavailable"; ids: Set<string> }
  classified: readonly Classified[]
  reach: Map<string, string[]>
  baselines: Record<string, unknown>
}

/** Test processes of a command may still be running: trials stop and the worktree is kept. */
class UnsettledProcesses extends Error {}

type Context = {
  settlement: Settlement
  history: AuditHistory
  runID: string
  root: string
  head: string
  command: string
  input: TestQualityInput
  dependencies: TestQualityDependencies
  scratch: string
  signal: AbortSignal | undefined
  files: ScopedSourceFiles
}

function receiptFacts(receipt: RunnerCheckReceipt) {
  return {
    exitCode: receipt.exitCode,
    timedOut: receipt.timedOut,
    aborted: receipt.aborted === true,
    durationMs: receipt.endedAt - receipt.startedAt,
    stdoutTail: tail(receipt.stdout),
    stderrTail: tail(receipt.stderr),
    processCleanup: receipt.processCleanup?.state ?? null,
  }
}

async function run(
  context: Context,
  id: string,
  command: string,
  extra: Record<string, string> = {},
  hardTimeoutMs?: number,
): Promise<RunnerCheckReceipt> {
  const environment = Object.fromEntries(
    Object.entries({ ...process.env, ...extra }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  )
  // Nothing is started once the run is cancelled, so a later failure cannot be a launch race.
  if (context.signal?.aborted) throw new Error(`cancelled before ${id}`)
  const check = context.dependencies.runCheck ?? runCheck
  let receipt: RunnerCheckReceipt
  try {
    receipt = await check(
      context.root,
      context.head,
      { id, command, ...(hardTimeoutMs === undefined ? {} : { hardTimeoutMs }) },
      join(context.scratch, `${id}.json`),
      {
        environment,
        profile: checkRunProfile(context.dependencies.profile),
        ...(context.signal ? { signal: context.signal } : {}),
      },
    )
  } catch (error) {
    // runCheck threw after launching: its termination was not observed to finish.
    // Marked in memory first: cleanup keeps the worktree even if storing the facts fails.
    context.settlement.unsettled.push(id)
    const stored = storeUnsettledFacts(context, id, { command, error: message(error) })
    throw new UnsettledProcesses(`${id}: process cleanup unknown: ${message(error)}${stored}`)
  }
  const settled = checkResourcesSettled(receipt)
  if (!settled) {
    context.settlement.unsettled.push(id)
    const stored = storeUnsettledFacts(context, id, processFacts(receipt))
    throw new UnsettledProcesses(
      `${id}: test processes may still run (${receipt.processCleanup?.state ?? "unknown"} ${receipt.processCleanup?.capability ?? ""} cleanup)${stored}`,
    )
  }
  if (receipt.aborted) storeProcessFacts(context, id, processFacts(receipt))
  // A cancelled command is not a test result: it never becomes a failed baseline or a kill.
  if (receipt.aborted) throw new Error(`cancelled during ${id}`)
  return receipt
}

/** The receipt's identity and every process-cleanup fact, as needed to find what is left. */
function processFacts(receipt: RunnerCheckReceipt) {
  return {
    command: receipt.command,
    ...(receipt.effectiveCommand ? { effectiveCommand: receipt.effectiveCommand } : {}),
    cwd: receipt.cwd,
    startedAt: receipt.startedAt,
    endedAt: receipt.endedAt,
    exitCode: receipt.exitCode,
    aborted: receipt.aborted === true,
    timedOut: receipt.timedOut,
    stopCause: receipt.stopCause ?? null,
    settled: checkResourcesSettled(receipt),
    processCleanup: receipt.processCleanup ?? null,
    ...(receipt.phases
      ? {
          phases: receipt.phases.map((phase) => ({
            command: phase.command,
            exitCode: phase.exitCode,
            processCleanup: phase.processCleanup ?? null,
          })),
          phasesComplete: receipt.phasesComplete ?? null,
        }
      : {}),
  }
}

/**
 * Stores the facts of a command already marked unsettled. A storage failure must not become an
 * ordinary trial failure (which would let trials continue): it is folded into the message of the
 * `UnsettledProcesses` that stops the run, and the receipt file stays in the retained scratch.
 */
function storeUnsettledFacts(context: Context, id: string, facts: Record<string, unknown>): string {
  try {
    storeProcessFacts(context, id, facts)
    return ""
  } catch (error) {
    return `; its facts were not stored (${message(error)}), the receipt file is kept`
  }
}

/** Stored before anything is decided from the receipt: one history section per command. */
function storeProcessFacts(context: Context, id: string, facts: Record<string, unknown>) {
  context.history.section(context.runID, `process:${id}`, { summary: { id, ...facts } })
}

async function install(context: Context): Promise<RunnerCheckReceipt | undefined> {
  // Only proven installs run unattended, as for every other profile consumer.
  for (const [index, entry] of runnableInstall(
    context.dependencies.profile,
    context.root,
  ).entries()) {
    if (entry.source === "none") continue
    const command = entry.source === "profile" ? entry.command : entry.argv.map(quote).join(" ")
    const receipt = await run(
      context,
      `install-${index}`,
      command,
      {},
      context.dependencies.profile.profile.installTimeoutMs ?? undefined,
    )
    if (!checkSucceeded(receipt)) return receipt
  }
  return undefined
}

async function readHits(path: string): Promise<{ loaded: boolean; ids: Set<string> }> {
  const text = await readFile(path, "utf8").catch(() => "")
  const lines = text.split("\n").filter(Boolean)
  return { loaded: lines.includes("#loaded"), ids: new Set(lines.filter((l) => l !== "#loaded")) }
}

function scoreOf(classified: readonly Classified[], complete: boolean) {
  if (!complete) return null
  const detected = classified.filter((m) => m.outcome === "killed" || m.outcome === "timeout")
  return classified.length === 0 ? null : detected.length / classified.length
}

const item = (m: Classified) => ({
  mutantID: m.id,
  path: m.path,
  line: m.line,
  column: m.column,
  operator: m.operator,
  change: m.change,
  function: m.function,
  original: m.original,
  replacement: m.replacement,
  ...(m.tests ? { tests: m.tests } : {}),
  ...(m.reason ? { reason: m.reason } : {}),
  ...(m.durationMs === undefined ? {} : { durationMs: m.durationMs }),
})

/** The outcome one finished trial receipt establishes. */
function classify(mutant: Mutant, receipt: RunnerCheckReceipt): Classified {
  const durationMs = receipt.endedAt - receipt.startedAt
  if (receipt.timedOut) return { ...mutant, outcome: "timeout", durationMs }
  if (receipt.exitCode === 0) return { ...mutant, outcome: "survived", durationMs }
  const tests = failedTests(`${receipt.stdout}\n${receipt.stderr}`)
  return { ...mutant, outcome: "killed", tests, durationMs }
}

async function trial(
  context: Context,
  mutant: Mutant,
  index: number,
  limitMs: number,
): Promise<Classified> {
  if (context.signal?.aborted) return { ...mutant, outcome: "incomplete", reason: "cancelled" }
  try {
    const env = { [MUTANT_ENV]: mutant.id, [HITS_ENV]: "" }
    return classify(mutant, await run(context, `trial-${index}`, context.command, env, limitMs))
  } catch (error) {
    if (error instanceof UnsettledProcesses) throw error
    return { ...mutant, outcome: "incomplete", reason: message(error) }
  }
}

/** Trials, one per mutant, until the limit or a cancel; the rest stay `not-run` or `incomplete`. */
async function trials(
  context: Context,
  queue: readonly Mutant[],
  limitMs: number,
): Promise<{ classified: Classified[]; stopped?: unknown }> {
  const classified: Classified[] = []
  const max = context.input.maxMutants ?? DEFAULT_MAX_MUTANTS
  let stopped: UnsettledProcesses | undefined
  for (const [index, mutant] of queue.entries()) {
    if (stopped) {
      classified.push({ ...mutant, outcome: "incomplete", reason: "stopped: unsettled processes" })
      continue
    }
    if (index >= max) {
      classified.push({ ...mutant, outcome: "not-run", reason: `beyond maxMutants ${max}` })
      continue
    }
    try {
      classified.push(await trial(context, mutant, index, limitMs))
    } catch (error) {
      stopped = error as UnsettledProcesses
      classified.push({ ...mutant, outcome: "incomplete", reason: stopped.message })
    }
  }
  if (stopped) return { classified, stopped }
  return context.signal?.aborted ? { classified, stopped: context.signal.reason } : { classified }
}

/** Redundancy needs complete trials whose every kill names its failing tests. */
function redundancyOf(complete: boolean, killed: readonly KilledTrial[], unattributed: number) {
  if (!complete) return "not-established: trials or execution evidence are incomplete"
  if (unattributed > 0)
    return `not-established: ${unattributed} killed mutants have no recognized failing test names`
  return killed.length === 0 ? "not-established: no mutant was killed" : "candidates"
}

function storeResults(
  context: Pick<Context, "history" | "runID" | "command">,
  input: Results,
  /** Why the resources are not settled, or why the run was interrupted; either withholds claims. */
  ending: { cleanupFailure?: string | undefined; interrupted?: string | undefined },
) {
  const { cleanupFailure, interrupted } = ending
  const { classified, covered, reach } = input
  const by = (outcome: Outcome) => classified.filter((m) => m.outcome === outcome).map(item)
  const unfinished = classified.filter((m) => m.outcome === "not-run" || m.outcome === "incomplete")
  // Without measured execution of the mutated source, a passing trial proves nothing about the
  // tests (they may import a build or a copy): no ratio, and no survivor is called weak.
  // Nor does a run whose test processes or worktree were left behind.
  const complete =
    unfinished.length === 0 &&
    input.skipped.length === 0 &&
    covered.status === "measured" &&
    cleanupFailure === undefined &&
    interrupted === undefined
  const killed: KilledTrial[] = classified
    .filter((m) => m.outcome === "killed")
    .map((m) => ({ mutantID: m.id, tests: m.tests ?? [] }))
  const unattributed = killed.filter((k) => k.tests.length === 0).length
  context.history.section(context.runID, "mutation", {
    summary: {
      status: complete ? "complete" : "incomplete",
      command: context.command,
      mutants: input.mutants.length,
      killed: by("killed").length,
      survived: by("survived").length,
      timeout: by("timeout").length,
      uncovered: by("uncovered").length,
      notRun: by("not-run").length,
      incomplete: by("incomplete").length,
      skippedFiles: input.skipped.length,
      cleanup: cleanupFailure ?? "settled",
      ...(interrupted ? { interrupted } : {}),
      detectedRatio: scoreOf(classified, complete),
      scoreBasis:
        "advisory: (killed + timeout) / all selected mutants, given only when every mutant was classified after a passing baseline, execution of the mutated source was measured and cleanup settled",
      baselines: input.baselines,
    },
    survived: by("survived"),
    uncovered: by("uncovered"),
    timeout: by("timeout"),
    killed: by("killed"),
    incomplete: [...by("not-run"), ...by("incomplete")],
    skipped: input.skipped,
  })
  const files = [...new Set(input.mutants.map((m) => m.path))]
  context.history.section(context.runID, "coverage", {
    summary: {
      status: covered.status,
      basis:
        covered.status === "measured"
          ? "measured: mutant sites the project's test command executed in the instrumented baseline run"
          : "unavailable: the instrumented runtime recorded nothing (no test process loaded it with node:fs available); every selected mutant was trialed instead",
      reached:
        covered.status === "measured"
          ? input.mutants.filter((m) => covered.ids.has(m.id)).length
          : null,
      mutants: input.mutants.length,
    },
    files: files.map((path) => {
      const own = input.mutants.filter((m) => m.path === path)
      return {
        path,
        mutants: own.length,
        reached:
          covered.status === "measured" ? own.filter((m) => covered.ids.has(m.id)).length : null,
      }
    }),
    unreached:
      covered.status === "measured"
        ? input.mutants
            .filter((m) => !covered.ids.has(m.id))
            .map((m) => ({ path: m.path, line: m.line, function: m.function, mutantID: m.id }))
        : [],
  })
  const redundancyStatus = redundancyOf(complete, killed, unattributed)
  context.history.section(context.runID, "killMatrix", {
    summary: {
      status: complete ? "complete" : "incomplete",
      tests: matrixRows(killed).length,
      killed: killed.length,
      unattributed,
      redundancy: redundancyStatus,
      cleanup: cleanupFailure ?? "settled",
      ...(interrupted ? { interrupted } : {}),
      weakBasis:
        "weak: mutants the tests executed (measured) that no test failed for; static reach lists the test files importing that source",
    },
    matrix: matrixRows(killed),
    weak: classified
      .filter((m) => m.outcome === "survived" && covered.ids.has(m.id))
      .map((m) => ({ ...item(m), staticTests: reach.get(m.path) ?? [] })),
    redundant: redundancyStatus === "candidates" ? redundancyCandidates(killed) : [],
  })
}

function storeStaticReach(context: Context, reach: Map<string, string[]>) {
  context.history.section(context.runID, "staticReach", {
    summary: {
      basis: "static: test files importing the source by a relative specifier; not execution",
      files: reach.size,
      unreached: [...reach.values()].filter((tests) => tests.length === 0).length,
    },
    files: [...reach].map(([path, tests]) => ({ path, tests })),
    unreached: [...reach].filter(([, tests]) => tests.length === 0).map(([path]) => ({ path })),
  })
}

function storeBaselineFailure(context: Context, stage: string, receipt: RunnerCheckReceipt) {
  const facts = receiptFacts(receipt)
  context.history.section(
    context.runID,
    "mutation",
    {
      summary: {
        status: "baseline-failed",
        stage,
        command: receipt.command,
        detectedRatio: null,
        scoreBasis: "none: a failing baseline cannot attribute test failures to mutants",
        baselines: { [stage]: facts },
      },
    },
    `${stage} failed (exit ${facts.exitCode}${facts.timedOut ? ", timed out" : ""}${facts.aborted ? ", cancelled" : ""}); no mutant trial ran`,
  )
}

/**
 * Two requested paths that are one real file (a symlink inside the worktree) are refused before
 * anything is instrumented: the second write would instrument already instrumented text, and its
 * restore would write that text back.
 */
async function checkAliases(context: Context) {
  const seen = new Map<string, string>()
  for (const path of context.input.files) {
    const real = await context.files.resolve(path)
    const first = seen.get(real)
    if (first) throw new Error(`${path} and ${first} are the same file`)
    seen.set(real, path)
  }
}

/** Every requested range lies inside its file at HEAD; one past the end is refused, not dropped. */
async function checkLineBounds(context: Context) {
  for (const [path, ranges] of Object.entries(context.input.lines ?? {})) {
    const text = await context.files.read(path)
    const count = text.split("\n").length - (text.endsWith("\n") ? 1 : 0)
    const beyond = ranges.find(([, end]) => end > count)
    if (beyond)
      throw new Error(
        `Line range ${beyond[0]}-${beyond[1]} of ${path} is past the end (${count} lines)`,
      )
  }
}

/** Instruments the selected files in the worktree; returns their mutants and skipped files. */
async function instrument(context: Context) {
  const mutate = context.dependencies.mutate ?? fallowMutate
  const { operators, lines } = context.input
  const configured = context.dependencies.profile.profile.fallowTimeoutMs
  const mutated = await mutate(
    {
      root: context.root,
      files: context.input.files,
      timeoutMs: configured === undefined ? 10 * 60_000 : configured,
      priority: "background",
      ...(context.signal ? { signal: context.signal } : {}),
    },
    { ...(operators ? { operators } : {}), ...(lines ? { lines } : {}) },
  )
  const skipped: Array<{ path: string; reason: string }> = []
  const mutants: Mutant[] = []
  for (const file of mutated) {
    const code = file.code === undefined ? undefined : withRuntime(file.code)
    if (file.error || code === undefined) {
      skipped.push({ path: file.path, reason: file.error ?? "no mutation prelude in the output" })
      continue
    }
    if (!file.mutants?.length) continue
    await context.files.write(file.path, code)
    mutants.push(...file.mutants.map((m) => ({ ...m, path: file.path })))
  }
  return { mutants, skipped }
}

/** Mutants the instrumented baseline executed; `unavailable` when the runtime recorded nothing. */
async function measured(hitsPath: string, mutants: readonly Mutant[]) {
  const hits = await readHits(hitsPath)
  const status = hits.loaded || hits.ids.size > 0 ? ("measured" as const) : ("unavailable" as const)
  if (status === "unavailable")
    return { covered: { status, ids: hits.ids }, queue: mutants, uncovered: [] }
  const uncovered: Classified[] = mutants
    .filter((m) => !hits.ids.has(m.id))
    .map((m) => ({ ...m, outcome: "uncovered" }))
  return {
    covered: { status, ids: hits.ids },
    queue: mutants.filter((m) => hits.ids.has(m.id)),
    uncovered,
  }
}

async function audit(context: Context): Promise<void> {
  await checkAliases(context)
  await checkLineBounds(context)
  const tracked = (await gitAsync(context.root, ["ls-files"])).split("\n").filter(Boolean)
  const reach = await staticReach(context.root, tracked, context.input.files)
  storeStaticReach(context, reach)

  const installed = await install(context)
  if (installed) return storeBaselineFailure(context, "install", installed)
  const original = await run(context, "baseline-original", context.command)
  if (!checkSucceeded(original)) return storeBaselineFailure(context, "baseline", original)

  const { mutants, skipped } = await instrument(context)
  const hitsPath = join(context.scratch, "hits-instrumented.txt")
  const instrumented = await run(context, "baseline-instrumented", context.command, {
    [HITS_ENV]: hitsPath,
    [MUTANT_ENV]: "",
  })
  if (!checkSucceeded(instrumented))
    return storeBaselineFailure(context, "instrumented-baseline", instrumented)
  const { covered, queue, uncovered } = await measured(hitsPath, mutants)
  const limitMs = trialLimit(instrumented.endedAt - instrumented.startedAt)
  const { classified, stopped } = await trials(context, queue, limitMs)
  context.settlement.results = {
    mutants,
    skipped,
    covered,
    classified: [...classified, ...uncovered],
    reach,
    baselines: {
      baseline: receiptFacts(original),
      instrumentedBaseline: receiptFacts(instrumented),
    },
  }
  if (stopped !== undefined) throw stopped instanceof Error ? stopped : new Error("cancelled")
}

async function settle(
  root: string | undefined,
  files: ScopedSourceFiles | undefined,
  workspace: ProofWorkspace,
  unsettled: readonly string[],
  scratch: string,
) {
  const lifecycle: Record<string, unknown> = { worktree: root ?? null }
  if (!root) return { ...lifecycle, created: false, restored: null, removed: false }
  // A test process that may still run may still write: restoring, resetting or removing under it
  // could race it, so the worktree, its instrumented sources and the receipts are all kept.
  if (unsettled.length > 0)
    return {
      ...lifecycle,
      created: true,
      restored: false,
      removed: false,
      retained: {
        reason: "test processes not proven gone",
        commands: unsettled,
        instrumented: files?.changed ?? [],
        receipts: scratch,
      },
    }
  const unrestored = files ? await files.restore() : []
  const dirty = await gitAsync(root, ["status", "--porcelain", "--untracked-files=no"]).catch(
    (error: unknown) => `unknown: ${message(error)}`,
  )
  // Tracked files are exactly HEAD again; whatever the tests wrote is discarded with the worktree.
  await gitAsync(root, ["checkout", "--", "."]).catch(() => "")
  await gitAsync(root, ["clean", "-fd"]).catch(() => "")
  let removed = false
  let reason: string | undefined
  try {
    await workspace.remove(root)
    removed = true
  } catch (error) {
    reason = message(error)
  }
  return {
    ...lifecycle,
    created: true,
    restored: unrestored.length === 0,
    unrestored,
    trackedChangesAfterRestore: dirty.split("\n").filter(Boolean),
    removed,
    ...(reason ? { removeFailure: reason } : {}),
  }
}

type LineRanges = Record<string, Array<[number, number]>>

/**
 * Files and line-filter keys in one canonical spelling. A filter key that names no requested file,
 * two spellings of one file, and a reversed range are refused: a filter must never fall away and
 * leave its file mutated whole.
 */
function canonicalScope(
  files: readonly string[],
  lines: LineRanges | undefined,
): { files: string[]; lines?: LineRanges } {
  const canonical = files.map((path) => ScopedSourceFiles.canonical(path))
  if (new Set(canonical).size !== canonical.length)
    throw new Error(`A source file is named twice: ${files.join(", ")}`)
  if (!lines) return { files: canonical }
  const bound: LineRanges = {}
  for (const [key, ranges] of Object.entries(lines)) {
    const path = ScopedSourceFiles.canonical(key)
    if (!canonical.includes(path)) throw new Error(`Line filter ${key} is not among the files`)
    if (bound[path]) throw new Error(`Line filter for ${path} is named twice`)
    for (const [start, end] of ranges)
      if (!(start >= 1 && start <= end))
        throw new Error(`Line range ${start}-${end} of ${path} is reversed or not 1-based`)
    bound[path] = ranges.map(([start, end]) => [start, end])
  }
  return { files: canonical, lines: bound }
}

export async function runTestQualityAudit(
  history: AuditHistory,
  input: TestQualityInput,
  actor: AuditActor,
  dependencies: TestQualityDependencies,
  signal?: AbortSignal,
) {
  const check = selectTestCheck(dependencies.profile.profile, input.checkID)
  const command = input.testTargets?.length
    ? `${check.command} ${input.testTargets.map(quote).join(" ")}`
    : check.command
  if (input.files.length === 0) throw new Error("Name at least one source file to mutate")
  input = { ...input, ...canonicalScope(input.files, input.lines) }
  const workspace = await realpath(input.workspace)
  const start = history.start(
    {
      requestID: input.requestID,
      workspace,
      phase: input.phase ?? "inspection",
      ...(input.taskID ? { taskID: input.taskID } : {}),
      ...(input.baselineRunID ? { baselineRunID: input.baselineRunID } : {}),
    },
    actor,
  )
  if (!start.created) return history.summary(start.run)
  const runID = start.run.runID
  const scratch = join(dependencies.scratchDirectory, runID)
  let root: string | undefined
  let files: ScopedSourceFiles | undefined
  let interrupted: string | undefined
  const settlement: Settlement = { unsettled: [] }
  try {
    await mkdir(scratch, { recursive: true, mode: 0o700 })
    const head = await gitAsync(workspace, ["rev-parse", "HEAD"])
    root = await dependencies.workspace.create({
      base: head,
      name: `test-quality-${runID.slice(0, 8)}`,
    })
    files = await ScopedSourceFiles.open(root)
    // Known before any test runs: the worktree a crash would leave behind.
    history.section(runID, "workspace", { summary: { worktree: root, head, command } })
    await audit({
      settlement,
      history,
      runID,
      root,
      head,
      command,
      input,
      dependencies,
      scratch,
      signal,
      files,
    })
  } catch (error) {
    interrupted = signal?.aborted ? `cancelled: ${message(signal.reason ?? error)}` : message(error)
  } finally {
    await finalize(
      { history, runID, command, scratch, settlement, root, files, interrupted },
      dependencies.workspace,
    )
  }
  return history.summary(history.get(runID))
}

/**
 * Settles the run's resources, then stores what depends on that: the trial summaries (whose
 * completeness and ratio a failed cleanup withholds), the lifecycle, and the final run state.
 */
async function finalize(
  run: {
    history: AuditHistory
    runID: string
    command: string
    scratch: string
    settlement: Settlement
    root: string | undefined
    files: ScopedSourceFiles | undefined
    interrupted: string | undefined
  },
  workspace: ProofWorkspace,
) {
  const { history, runID, settlement } = run
  const lifecycle = await settle(run.root, run.files, workspace, settlement.unsettled, run.scratch)
  // A worktree left behind or a source not restored keeps the run incomplete, whatever ran.
  const unsettled = settlement.unsettled.length
    ? `, unsettled ${settlement.unsettled.join(", ")}`
    : ""
  const cleanupFailure =
    lifecycle.created && (lifecycle.restored !== true || lifecycle.removed !== true)
      ? `cleanup incomplete: restored ${lifecycle.restored}, removed ${lifecycle.removed}${unsettled}`
      : undefined
  // An interrupted run (a cancel that arrived after the last trial included) claims no ratio.
  const withheld = run.interrupted ?? cleanupFailure
  if (settlement.results)
    storeResults({ history, runID, command: run.command }, settlement.results, {
      cleanupFailure,
      interrupted: run.interrupted,
    })
  history.section(runID, "lifecycle", { summary: lifecycle })
  // Receipts stay with a retained worktree: they name the processes that may still run.
  if (settlement.unsettled.length === 0) await rm(run.scratch, { recursive: true, force: true })
  history.finish(runID, withheld)
}

/** Where a run keeps receipts and hit files: beside the task database, never in the worktree. */
export function testQualityScratch(repositoryPath: string): string {
  return join(dirname(repositoryPath), "test-quality")
}
