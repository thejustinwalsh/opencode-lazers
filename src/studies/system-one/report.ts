import type {
  ModelCatalogCost,
  SystemOneStudyAttempt,
  SystemOneStudyCase,
  SystemOneStudyResult,
  SystemOneStudyRoute,
} from "./contract.ts"
import { SYSTEM_ONE_CORPUS } from "./corpus.ts"
import { routeKey } from "./routes.ts"

function percentile(values: readonly number[], fraction: number): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)]!
}

type Quote = { input: number; output: number }

function applicableQuote(costs: readonly ModelCatalogCost[], inputTokens: number): Quote | null {
  const eligible = costs
    .filter((cost) => !cost.tier || inputTokens >= cost.tier.size)
    .sort((left, right) => (left.tier?.size ?? 0) - (right.tier?.size ?? 0))
  const cost = eligible.at(-1)
  return cost ? { input: cost.input, output: cost.output } : null
}

function uncachedCatalogEstimate(attempt: SystemOneStudyAttempt) {
  if (attempt.route.kind !== "opencode-go" || !attempt.route.catalogCost?.length)
    return { amountUSD: null, reason: "no current native-catalog quote for this route" }
  if (attempt.usage.inputTokens === null)
    return { amountUSD: null, reason: "input-token usage was not reported" }
  const quote = applicableQuote(attempt.route.catalogCost, attempt.usage.inputTokens)
  if (!quote) return { amountUSD: null, reason: "no applicable native-catalog tier" }
  if (attempt.usage.outputTokens === null && quote.output !== 0)
    return { amountUSD: null, reason: "output-token usage was not reported" }
  const amountUSD =
    (attempt.usage.inputTokens * quote.input + (attempt.usage.outputTokens ?? 0) * quote.output) /
    1_000_000
  return { amountUSD, reason: null }
}

function probabilitiesFor(attempt: SystemOneStudyAttempt) {
  return attempt.answer?.probabilities
}

function meanProbabilityDelta(
  left: Record<string, number>,
  right: Record<string, number>,
): number | null {
  const labels = Object.keys(left)
  if (labels.length !== Object.keys(right).length || labels.some((label) => !(label in right)))
    return null
  return (
    labels.reduce((sum, label) => sum + Math.abs(left[label]! - right[label]!), 0) / labels.length
  )
}

type AnswerPair = {
  attempt: AnsweredAttempt
  baseline: AnsweredAttempt
}

function localAnswersByCase(attempts: readonly SystemOneStudyAttempt[]) {
  const local = new Map(
    attempts
      .filter(
        (attempt): attempt is AnsweredAttempt =>
          attempt.route.kind === "local-d1" &&
          attempt.outcome === "answered" &&
          Boolean(attempt.answer),
      )
      .map((attempt) => [`${attempt.caseID}\u0000${attempt.repetition}`, attempt]),
  )
  return local
}

function answerPairs(
  attempts: readonly SystemOneStudyAttempt[],
  route: SystemOneStudyRoute,
): AnswerPair[] {
  const local = localAnswersByCase(attempts)
  const key = routeKey(route)
  return attempts
    .filter(
      (attempt): attempt is AnsweredAttempt =>
        routeKey(attempt.route) === key &&
        attempt.outcome === "answered" &&
        Boolean(attempt.answer),
    )
    .flatMap((attempt) => {
      const baseline = local.get(`${attempt.caseID}\u0000${attempt.repetition}`)
      return baseline ? [{ attempt, baseline }] : []
    })
}

function agreementWithLocal(
  attempts: readonly SystemOneStudyAttempt[],
  route: SystemOneStudyRoute,
) {
  if (route.kind !== "opencode-go")
    return {
      compared: 0,
      sameLabel: 0,
      labelAgreement: null,
      probabilityComparisons: 0,
      meanAbsoluteProbabilityDelta: null,
    }
  const pairs = answerPairs(attempts, route)
  const probabilityDeltas = pairs.flatMap(({ attempt, baseline }) => {
    const delta = meanProbabilityDelta(probabilitiesFor(attempt)!, probabilitiesFor(baseline)!)
    return delta === null ? [] : [delta]
  })
  return {
    compared: pairs.length,
    sameLabel: pairs.filter(
      ({ attempt, baseline }) => attempt.answer.label === baseline.answer.label,
    ).length,
    labelAgreement: pairs.length
      ? pairs.filter(({ attempt, baseline }) => attempt.answer.label === baseline.answer.label)
          .length / pairs.length
      : null,
    probabilityComparisons: probabilityDeltas.length,
    meanAbsoluteProbabilityDelta: probabilityDeltas.length
      ? probabilityDeltas.reduce((sum, delta) => sum + delta, 0) / probabilityDeltas.length
      : null,
  }
}

function answeredByCase(attempts: readonly SystemOneStudyAttempt[], route: SystemOneStudyRoute) {
  const byCase = new Map<string, AnsweredAttempt[]>()
  for (const attempt of attempts.filter(
    (item): item is AnsweredAttempt =>
      routeKey(item.route) === routeKey(route) &&
      item.outcome === "answered" &&
      Boolean(item.answer),
  )) {
    const rows = byCase.get(attempt.caseID) ?? []
    rows.push(attempt)
    byCase.set(attempt.caseID, rows)
  }
  return byCase
}

function pairCount(count: number) {
  return (count * (count - 1)) / 2
}

function sameLabelPairCount(rows: readonly AnsweredAttempt[]) {
  const labels = new Map<string, number>()
  for (const row of rows) {
    const label = row.answer.label
    labels.set(label, (labels.get(label) ?? 0) + 1)
  }
  return [...labels.values()].reduce((sum, count) => sum + pairCount(count), 0)
}

function repeatStability(attempts: readonly SystemOneStudyAttempt[], route: SystemOneStudyRoute) {
  const byCase = answeredByCase(attempts, route)
  const compared = [...byCase.values()].reduce((sum, rows) => sum + pairCount(rows.length), 0)
  const same = [...byCase.values()].reduce((sum, rows) => sum + sameLabelPairCount(rows), 0)
  return { compared, same, rate: compared ? same / compared : null }
}

type AnsweredAttempt = SystemOneStudyAttempt & {
  answer: NonNullable<SystemOneStudyAttempt["answer"]>
}

function answeredAttempts(attempts: readonly SystemOneStudyAttempt[]): AnsweredAttempt[] {
  return attempts.filter(
    (attempt): attempt is AnsweredAttempt =>
      attempt.outcome === "answered" && Boolean(attempt.answer),
  )
}

type QualityCounts = {
  correct: number
  useful: number
  labels: Record<string, number>
  probabilitySums: Record<string, Record<string, number>>
  probabilityCounts: Record<string, number>
}

function collectQualityCounts(
  answered: readonly AnsweredAttempt[],
  cases: readonly SystemOneStudyCase[],
): QualityCounts {
  const caseByID = new Map(cases.map((testCase) => [testCase.id, testCase]))
  const labels: Record<string, number> = {}
  const probabilitySums: Record<string, Record<string, number>> = {}
  const probabilityCounts: Record<string, number> = {}
  let correct = 0
  let useful = 0

  for (const attempt of answered) {
    const testCase = caseByID.get(attempt.caseID)
    if (!testCase) continue
    const label = attempt.answer.label
    labels[label] = (labels[label] ?? 0) + 1
    if (label === testCase.oracle.expected) correct++
    if (testCase.oracle.useful.includes(label)) useful++
    addProbabilityCount(probabilitySums, probabilityCounts, testCase.kind, attempt.answer)
  }
  return { correct, useful, labels, probabilitySums, probabilityCounts }
}

function addProbabilityCount(
  sumsByType: Record<string, Record<string, number>>,
  countsByType: Record<string, number>,
  kind: string,
  answer: NonNullable<SystemOneStudyAttempt["answer"]>,
) {
  const sums = (sumsByType[kind] ??= {})
  for (const [label, probability] of Object.entries(answer.probabilities))
    sums[label] = (sums[label] ?? 0) + probability
  countsByType[kind] = (countsByType[kind] ?? 0) + 1
}

function meanProbabilities(
  sumsByType: Record<string, Record<string, number>>,
  countsByType: Record<string, number>,
) {
  const probabilityMeans = Object.fromEntries(
    Object.entries(sumsByType).map(([kind, sums]) => [
      kind,
      Object.fromEntries(
        Object.entries(sums).map(([label, value]) => [label, value / countsByType[kind]!]),
      ),
    ]),
  )
  return probabilityMeans
}

function qualitySummary(
  answered: readonly AnsweredAttempt[],
  cases: readonly SystemOneStudyCase[],
  expected: number,
) {
  const counts = collectQualityCounts(answered, cases)
  return {
    oracleCases: expected,
    correct: {
      count: counts.correct,
      amongAnswered: answered.length ? counts.correct / answered.length : null,
      ofScheduled: expected ? counts.correct / expected : null,
    },
    useful: {
      count: counts.useful,
      amongAnswered: answered.length ? counts.useful / answered.length : null,
      ofScheduled: expected ? counts.useful / expected : null,
    },
    answerLabelDistribution: counts.labels,
    meanProbabilitiesByQuestionType: meanProbabilities(
      counts.probabilitySums,
      counts.probabilityCounts,
    ),
    probabilitySamplesByQuestionType: counts.probabilityCounts,
  }
}

function requestSummary(
  attempts: readonly SystemOneStudyAttempt[],
  answered: readonly AnsweredAttempt[],
  expected: number,
) {
  return {
    scheduled: expected,
    attempted: attempts.length,
    issued: attempts.filter((attempt) => attempt.elapsedMs !== null).length,
    answered: answered.length,
    unsupported: attempts.filter((attempt) => attempt.outcome === "unsupported").length,
    malformed: attempts.filter((attempt) => attempt.outcome === "malformed").length,
    errors: attempts.filter((attempt) => attempt.outcome === "error").length,
  }
}

function latencySummary(
  attempts: readonly SystemOneStudyAttempt[],
  answered: readonly AnsweredAttempt[],
) {
  const allLatency = attempts.flatMap((attempt) =>
    attempt.elapsedMs === null ? [] : [attempt.elapsedMs],
  )
  const answerLatency = answered.flatMap((attempt) =>
    attempt.elapsedMs === null ? [] : [attempt.elapsedMs],
  )
  return {
    issuedRequests: {
      samples: allLatency.length,
      p50: percentile(allLatency, 0.5),
      p95: percentile(allLatency, 0.95),
    },
    answered: {
      samples: answerLatency.length,
      p50: percentile(answerLatency, 0.5),
      p95: percentile(answerLatency, 0.95),
    },
  }
}

function usageSummary(attempts: readonly SystemOneStudyAttempt[]) {
  const inputKnown = attempts.filter((attempt) => attempt.usage.inputTokens !== null)
  const outputKnown = attempts.filter((attempt) => attempt.usage.outputTokens !== null)
  return {
    input: {
      measuredCalls: inputKnown.length,
      missingCalls: attempts.length - inputKnown.length,
      tokens: inputKnown.reduce((sum, attempt) => sum + attempt.usage.inputTokens!, 0),
    },
    output: {
      measuredCalls: outputKnown.length,
      missingCalls: attempts.length - outputKnown.length,
      tokens: outputKnown.reduce((sum, attempt) => sum + attempt.usage.outputTokens!, 0),
    },
    cacheTokens: null,
  }
}

function pricingSummary(attempts: readonly SystemOneStudyAttempt[], route: SystemOneStudyRoute) {
  const estimates = attempts.map(uncachedCatalogEstimate)
  const priced = estimates.filter(
    (estimate): estimate is { amountUSD: number; reason: null } => estimate.amountUSD !== null,
  )
  const priceReasons: Record<string, number> = {}
  for (const estimate of estimates)
    if (estimate.reason) priceReasons[estimate.reason] = (priceReasons[estimate.reason] ?? 0) + 1
  return {
    quoteSource:
      route.kind === "opencode-go" && route.catalogCost?.length
        ? "OpenCode native model.list catalog"
        : null,
    pricedUncachedEstimates: priced.length,
    unpricedAttempts: estimates.length - priced.length,
    knownUncachedSubtotalUSD: priced.length
      ? priced.reduce((sum, item) => sum + item.amountUSD, 0)
      : null,
    completeUncachedEstimate: estimates.length > 0 && priced.length === estimates.length,
    exactMarketCostUSD: null,
    exactCostLimit: "generate.decisions usage does not expose cached-input token counts",
    unpricedReasons: priceReasons,
  }
}

function summarizeRoute(
  result: SystemOneStudyResult,
  route: SystemOneStudyRoute,
  cases: readonly SystemOneStudyCase[],
) {
  const routeAttempts = result.attempts.filter(
    (attempt) => routeKey(attempt.route) === routeKey(route),
  )
  const answered = answeredAttempts(routeAttempts)
  const expected = cases.length * result.repetitions
  return {
    route,
    requests: requestSummary(routeAttempts, answered, expected),
    quality: qualitySummary(answered, cases, expected),
    agreementWithLocalD1: agreementWithLocal(result.attempts, route),
    repeatLabelStability: repeatStability(result.attempts, route),
    latencyMs: latencySummary(routeAttempts, answered),
    usage: usageSummary(routeAttempts),
    pricing: pricingSummary(routeAttempts, route),
  }
}

export function summarizeSystemOneStudy(
  result: SystemOneStudyResult,
  cases: readonly SystemOneStudyCase[] = SYSTEM_ONE_CORPUS,
) {
  return {
    corpus: result.corpus,
    repetitions: result.repetitions,
    routes: result.routeSelection.selectedRoutes.map((route) =>
      summarizeRoute(result, route, cases),
    ),
  }
}
