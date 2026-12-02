import type { ModelCandidate } from "./comparison-presentation.ts"
import { routeIdentityKey } from "./model-groups.ts"
import { EPOCH_ATTRIBUTION } from "./source-schema.ts"

/** One public benchmark defines a comparison, with a single scale across all models. */
export type ScoreBasis =
  | {
      source: "artificial-analysis"
      label: "Coding index" | "Engineering index"
      caption: string
      benchmarkID: null
    }
  | {
      source: "epoch"
      /** e.g. "SWE-bench Verified (%)": the axis and column title. */
      label: string
      /** The source line, with attribution. */
      caption: string
      benchmarkID: string
    }

/** Preference between equally covered Epoch benchmarks: the software-engineering one first. */
const EPOCH_BENCHMARK_ORDER = [
  "swe-bench-verified",
  "aider-polyglot",
  "terminal-bench",
  "deepswe",
  "gso",
  "frontierswe",
]

/** The preferred benchmark keeps the lead while it reaches at least this share of the best's coverage. */
const PREFERRED_COVERAGE_SHARE = 0.8

export const AA_BASIS: ScoreBasis = {
  source: "artificial-analysis",
  label: "Coding index",
  caption: "Artificial Analysis Coding Index",
  benchmarkID: null,
}

const AA_ENGINEERING_BASIS: ScoreBasis = {
  source: "artificial-analysis",
  label: "Engineering index",
  caption: "Artificial Analysis Engineering Index",
  benchmarkID: null,
}

/** The route's best score on one Epoch benchmark, as a percent; the rows behind it. */
export function epochScore(candidate: ModelCandidate, benchmarkID: string) {
  const rows = (candidate.publicBenchmarks ?? []).filter((row) => row.benchmarkID === benchmarkID)
  if (!rows.length) return null
  const best = rows.reduce((left, right) => (right.score > left.score ? right : left))
  return { value: Math.round(best.score * 1000) / 10, best, rows }
}

export type ScoreChoice = {
  basis: ScoreBasis
  /** Routes with an Artificial Analysis score. */
  aaRoutes: number
  aaBasis: ScoreBasis
  /** Routes with a score, per Epoch benchmark. */
  epochRoutes: Record<string, number>
}

/** The bases a user may pick between, most covered first; `key` is `aa` or an Epoch benchmark id. */
export type ScoreOption = { key: string; basis: ScoreBasis; routes: number }

const epochBasis = (id: string, name: string): ScoreBasis => ({
  source: "epoch",
  label: `${name} (%)`,
  caption: `${name} · ${EPOCH_ATTRIBUTION}`,
  benchmarkID: id,
})

/** A public-catalog model's scored rows: what the first page lists beyond the loaded routes. */
export type ScoredListing = {
  providerID: string
  modelID: string
  benchmarks: ReadonlyArray<{ benchmarkID: string; benchmark: string }>
}

export function scoreOptions(
  candidates: readonly ModelCandidate[],
  external: readonly ScoredListing[] = [],
): ScoreOption[] {
  const choice = chooseScoreBasis(candidates, null, external)
  const names = new Map<string, string>()
  for (const candidate of candidates)
    for (const row of candidate.publicBenchmarks ?? []) names.set(row.benchmarkID, row.benchmark)
  for (const listing of external)
    for (const row of listing.benchmarks) names.set(row.benchmarkID, row.benchmark)
  const options: ScoreOption[] = Object.entries(choice.epochRoutes).map(([id, routes]) => ({
    key: id,
    basis: epochBasis(id, names.get(id) ?? id),
    routes,
  }))
  if (choice.aaRoutes > 0)
    options.push({ key: "aa", basis: choice.aaBasis, routes: choice.aaRoutes })
  return options.toSorted((a, b) => b.routes - a.routes || a.key.localeCompare(b.key))
}

export function chooseScoreBasis(
  candidates: readonly ModelCandidate[],
  /** A basis the user picked (`aa` or an Epoch benchmark id); used when it has any coverage. */
  picked?: string | null,
  /** Scored public-catalog models: counted with the loaded routes, once per model. */
  external: readonly ScoredListing[] = [],
): ScoreChoice {
  const engineering = new Set<string>()
  const coding = new Set<string>()
  const epoch = new Map<string, Set<string>>()
  for (const listing of external) {
    const key = routeIdentityKey(listing)
    for (const row of listing.benchmarks)
      epoch.set(row.benchmarkID, (epoch.get(row.benchmarkID) ?? new Set()).add(key))
  }
  for (const candidate of candidates) {
    const key = routeIdentityKey(candidate.identity)
    if (candidate.benchmarkCorrespondence.status === "exact") {
      if (candidate.externalBenchmark?.engineeringIndex != null) engineering.add(key)
      if (candidate.externalBenchmark?.codingIndex != null) coding.add(key)
    }
    for (const row of candidate.publicBenchmarks ?? [])
      epoch.set(row.benchmarkID, (epoch.get(row.benchmarkID) ?? new Set()).add(key))
  }
  const epochRoutes = Object.fromEntries([...epoch].map(([id, keys]) => [id, keys.size]))
  const aaBasis = engineering.size ? AA_ENGINEERING_BASIS : AA_BASIS
  const aaRoutes = engineering.size || coding.size
  if (picked) {
    if (picked === "aa" && aaRoutes > 0) return { basis: aaBasis, aaBasis, aaRoutes, epochRoutes }
    if (epochRoutes[picked]) {
      const name =
        [
          ...candidates.flatMap((c) => c.publicBenchmarks ?? []),
          ...external.flatMap((l) => l.benchmarks),
        ].find((row) => row.benchmarkID === picked)?.benchmark ?? picked
      return { basis: epochBasis(picked, name), aaBasis, aaRoutes, epochRoutes }
    }
  }
  const order = (id: string) => {
    const at = EPOCH_BENCHMARK_ORDER.indexOf(id)
    return at < 0 ? EPOCH_BENCHMARK_ORDER.length : at
  }
  const ranked = Object.entries(epochRoutes).toSorted(
    ([a, left], [b, right]) => right - left || order(a) - order(b),
  )
  // SWE-bench Verified is the recognised software-engineering score: it leads unless another
  // benchmark covers clearly more of the loaded models.
  const preferred = ranked.find(([id]) => id === EPOCH_BENCHMARK_ORDER[0])
  const best =
    preferred && preferred[1] >= (ranked[0]?.[1] ?? 0) * PREFERRED_COVERAGE_SHARE
      ? preferred
      : ranked[0]
  if (best && best[1] > aaRoutes) {
    const name =
      [
        ...candidates.flatMap((c) => c.publicBenchmarks ?? []),
        ...external.flatMap((l) => l.benchmarks),
      ].find((row) => row.benchmarkID === best[0])?.benchmark ?? best[0]
    return {
      basis: {
        source: "epoch",
        label: `${name} (%)`,
        caption: `${name} · ${EPOCH_ATTRIBUTION}`,
        benchmarkID: best[0],
      },
      aaBasis,
      aaRoutes,
      epochRoutes,
    }
  }
  return { basis: aaBasis, aaBasis, aaRoutes, epochRoutes }
}

/** A route's score on the chosen basis: the value, and what it is called. */
export function scoreOn(candidate: ModelCandidate, basis: ScoreBasis) {
  if (basis.source === "epoch") {
    const score = epochScore(candidate, basis.benchmarkID!)
    return score
      ? {
          value: score.value,
          displayName: score.best.modelVersion,
          permaslug: score.best.modelVersion,
        }
      : null
  }
  const external = candidate.externalBenchmark
  if (candidate.benchmarkCorrespondence.status !== "exact" || !external) return null
  const value =
    basis.label === "Engineering index" ? external.engineeringIndex : external.codingIndex
  if (value == null) return null
  return {
    value,
    displayName: external.displayName,
    permaslug: external.modelPermaslug,
  }
}
