import type { OwnedOperationRead } from "../managed-usage/owned-operation.ts"
import { operationEffort } from "../trajectory/operation-effort.ts"
import type { ManagedUsageIndexReader } from "./managed-usage-valuation.ts"
import { valueMeasuredCalls } from "./managed-usage-valuation.ts"
import { addDecimal, decimal, decimalNumber, type Decimal } from "./valuation.ts"

export function sumMeasured(values: readonly (number | null)[]) {
  if (values.some((value) => value === null)) return null
  let total: Decimal = { coefficient: 0n, scale: 0 }
  for (const value of values) {
    const parsed = decimal(value!)
    if (!parsed) return null
    total = addDecimal(total, parsed)
  }
  return decimalNumber(total)
}

/** Complete exclusively-owned calls only; no cumulative snapshot pricing and no
 * API-reported charge. Native totals are a coverage cross-check, not another sum.
 */
export async function valueOwnedOperation(
  read: OwnedOperationRead,
  readIndex: ManagedUsageIndexReader,
  signal: AbortSignal,
) {
  const calls = read.messages.filter((message) => message.type === "assistant")
  const effort = read.issues.length ? null : operationEffort(read.messages)
  // The pinned host combines short and long Claude cache writes into one token count.
  // An Architect report may contain both. Its current market pin has only one cache-write rate.
  const ambiguousCachePrice =
    read.operation.reportChildren &&
    read.coverage.native?.agent === "architect" &&
    calls.some(
      ({ route, categories }) =>
        (categories?.cacheWrite.tokens ?? 0) > 0 &&
        ((route?.providerID === "anthropic" && route.modelID.startsWith("claude-")) ||
          (route?.providerID === "openrouter" && route.modelID.startsWith("anthropic/claude-"))),
    )
  const issues = ambiguousCachePrice
    ? [
        ...read.issues,
        "Claude Architect cache-write tokens have no retention-tier breakdown and matching market rates.",
      ]
    : read.issues
  let prices: Awaited<ReturnType<typeof valueMeasuredCalls>> = []
  try {
    if (!issues.length)
      prices = await valueMeasuredCalls(
        calls.map((call) => ({
          route: call.route,
          routeStatus: call.route ? "observed" : "missing",
          categories: call.categories!,
        })),
        readIndex,
        signal,
      )
  } catch {
    signal.throwIfAborted()
  }
  const money =
    issues.length || !calls.length || prices.length !== calls.length
      ? null
      : sumMeasured(prices.map((price) => price.quote.valueUSD))
  return {
    money,
    effort,
    source: {
      operation: read.operation,
      measurement: read.source,
      issues,
      coverage: read.coverage as typeof read.coverage | null,
      prices,
      calls: read.messages,
      checks: [] as Array<{ startedAt: number | null; endedAt: number | null }>,
      effortBasis:
        "union of measured native assistant execution spans, including nested tools; no wall-age substitution",
    },
  }
}
export type OperationValue = Awaited<ReturnType<typeof valueOwnedOperation>>
