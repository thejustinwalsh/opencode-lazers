import type { HostMessage } from "../../core/host-messages.ts"
import { dateMillis } from "../../transcript-meta/step.ts"
import { object } from "../../trajectory/message-events.ts"

/**
 * Native idle is bounded by the immediately following retained message, not by the next event
 * that happens to render. Never bridge a host page boundary, missing time or reversed clock.
 * This proves only this session's inactivity; the panel must account for every other track.
 */
export function nativeIdleCoverage(message: HostMessage, next: HostMessage | undefined) {
  if (message.type !== "idle" || !next) return undefined
  const start = dateMillis(object(message.time)?.created)
  const end = dateMillis(object(next.time)?.created)
  return start !== null && end !== null && end > start
    ? { endAt: end, basis: "native-adjacent-message" as const }
    : undefined
}
