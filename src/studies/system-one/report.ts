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
  const local = new Map(
    attempts
      .filter((attempt) => attempt.route.kind === "local-d1" && attempt.outcome === "answered")
      .map((attempt) => [`${attempt.caseID}\u0000${attempt.repetition}`, attempt]),
  )
  let compared = 0
  let sameLabel = 0
  let probabilityComparisons = 0
  let probabilityDelta = 0
  for (const attempt of attempts) {
    if (
      routeKey(attempt.route) !== routeKey(route) ||
      attempt.outcome !== "answered" ||
      !attempt.answer
    )
      continue
    const baseline = local.get(`${attempt.caseID}\u0000${attempt.repetition}`)
    if (!baseline?.answer) continue
    compared++
    if (attempt.answer.label === baseline.answer.label) sameLabel++
    const delta = meanProbabilityDelta(probabilitiesFor(attempt)!, probabilitiesFor(baseline)!)
    if (delta === null) continue
    probabilityComparisons++
    probabilityDelta += delta
  }
  return {
    compared,
    sameLabel,
    labelAgreement: compared ? sameLabel / compared : null,
    probabilityComparisons,
    meanAbsoluteProbabilityDelta: probabilityComparisons
      ? probabilityDelta / probabilityComparisons
      : null,
  }
}

function repeatStability(attempts: readonly SystemOneStudyAttempt[], route: SystemOneStudyRoute) {
  const byCase = new Map<string, SystemOneStudyAttempt[]>()
  for (const attempt of attempts) {
    if (routeKey(attempt.route) !== routeKey(route) || attempt.outcome !== "answered") continue
    const rows = byCase.get(attempt.caseID) ?? []
    rows.push(attempt)
    byCase.set(attempt.caseID, rows)
  }
  let compared = 0
  let same = 0
  for (const rows of byCase.values()) {
    compared += (rows.length * (rows.length - 1)) / 2
    const labels = new Map<string, number>()
    for (const row of rows) {
      const label = row.answer!.label
      labels.set(label, (labels.get(label) ?? 0) + 1)
    }
    for (const count of labels.values()) same += (count * (count - 1)) / 2
  }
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

function qualitySummary(
  answered: readonly AnsweredAttempt[],
  cases: readonly SystemOneStudyCase[],
  expected: number,
) {
  const caseByID = new Map(cases.map((testCase) => [testCase.id, testCase]))
  const labels: Record<string, number> = {}
  const probabilitySums: Record<string, Record<string, number>> = {}
  const probabilityCounts: Record<string, number> = {}
  let correct = 0
  let useful = 0
  for (const attempt of answered) {
    const testCase = caseByID.get(attempt.caseID)
    if (!testCase) continue
    labels[attempt.answer.label] = (labels[attempt.answer.label] ?? 0) + 1
    if (attempt.answer.label === testCase.oracle.expected) correct++
    if (testCase.oracle.useful.includes(attempt.answer.label)) useful++
    const sums = (probabilitySums[testCase.kind] ??= {})
    for (const [label, probability] of Object.entries(attempt.answer.probabilities))
      sums[label] = (sums[label] ?? 0) + probability
    probabilityCounts[testCase.kind] = (probabilityCounts[testCase.kind] ?? 0) + 1
  }
  const probabilityMeans = Object.fromEntries(
    Object.entries(probabilitySums).map(([kind, sums]) => [
      kind,
      Object.fromEntries(
        Object.entries(sums).map(([label, value]) => [label, value / probabilityCounts[kind]!]),
      ),
    ]),
  )
  return {
    oracleCases: expected,
    correct: {
      count: correct,
      amongAnswered: answered.length ? correct / answered.length : null,
      ofScheduled: expected ? correct / expected : null,
    },
    useful: {
      count: useful,
      amongAnswered: answered.length ? useful / answered.length : null,
      ofScheduled: expected ? useful / expected : null,
    },
    answerLabelDistribution: labels,
    meanProbabilitiesByQuestionType: probabilityMeans,
    probabilitySamplesByQuestionType: probabilityCounts,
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
