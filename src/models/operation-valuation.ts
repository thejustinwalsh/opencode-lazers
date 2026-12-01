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
  let prices: Awaited<ReturnType<typeof valueMeasuredCalls>> = []
  try {
    if (!read.issues.length)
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
    read.issues.length || !calls.length || prices.length !== calls.length
      ? null
      : sumMeasured(prices.map((price) => price.quote.valueUSD))
  return {
    money,
    effort,
    source: {
      operation: read.operation,
      measurement: read.source,
      issues: read.issues,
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
