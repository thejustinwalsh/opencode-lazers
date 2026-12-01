import type { TranscriptMeasurement } from "../transcript-meta/measurements.ts"

/** Active elapsed execution, including provider/tool time, not CPU time or task
 * wall age. Union within one session prevents tool/check overlap double counts.
 * Independent session operations can subsequently be summed.
 */
export function activeSpanUnion(
  spans: readonly { startedAt: number | null; endedAt: number | null }[],
) {
  if (!spans.length) return null
  const sorted: Array<[number, number]> = []
  for (const span of spans) {
    if (span.startedAt === null || span.endedAt === null) return null
    if (
      !Number.isFinite(span.startedAt) ||
      !Number.isFinite(span.endedAt) ||
      span.endedAt < span.startedAt
    )
      return null
    sorted.push([span.startedAt, span.endedAt])
  }
  sorted.sort((a, b) => a[0] - b[0])
  let end = sorted[0]![0]
  let total = 0
  for (const [start, stop] of sorted) {
    total += Math.max(0, stop - Math.max(start, end))
    end = Math.max(end, stop)
  }
  return total
}

export function operationEffort(messages: TranscriptMeasurement[]) {
  return activeSpanUnion(messages.filter((message) => message.type === "assistant"))
}
