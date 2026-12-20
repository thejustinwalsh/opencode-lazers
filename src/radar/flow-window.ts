export const FLOW_WINDOW_MS = 120_000

/** Keep the usual 18-row lane cheap. Bursts expand only while omitted rows may still
 * intersect Flow's time range. A genuinely oversized burst retains its coverage warning. */
export function nextActivityWindow(
  window: number,
  after: number | "more",
  oldest: number | null,
  now: number,
) {
  const maximum = 144
  if (after === 0 || oldest === null || oldest < now - FLOW_WINDOW_MS || window >= maximum)
    return window
  return Math.min(maximum, window * 2)
}
