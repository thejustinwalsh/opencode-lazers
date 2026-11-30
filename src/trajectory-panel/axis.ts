/**
 * The one time-to-position transform for the trajectory plot. Attempt rails, check intervals,
 * tool and file marks, ruler ticks, gridlines and idle breaks all place themselves through
 * `Axis.place`, so they stay aligned through compression, zoom and scroll.
 *
 * A proven idle stretch of `IDLE_MIN_MS` or more is drawn as a narrow
 * break. Real timestamps are never altered: only their screen position is.
 */

const IDLE_MIN_MS = 60_000
const IDLE_SHOWN_MIN_MS = 8_000
const IDLE_SHOWN_SHARE = 0.02

export type IdleSpan = { startMs: number; endMs: number }

export type Axis = {
  /** Elapsed milliseconds since the origin, as a percent of the plot width. */
  place: (elapsedMs: number) => number
  /** Inverse of place, for viewport acquisition and preserving real-time anchors. */
  elapsed: (percent: number) => number
  /** Compressed idle stretches in elapsed time, in order. */
  idle: readonly IdleSpan[]
}

type Piece = { start: number; end: number; shownStart: number; shownEnd: number }

export function linearAxis(durationMs: number): Axis {
  return {
    place: (elapsed) =>
      durationMs <= 0 ? 0 : Math.max(0, Math.min(100, (elapsed / durationMs) * 100)),
    elapsed: (percent) => (Math.max(0, Math.min(100, percent)) * Math.max(0, durationMs)) / 100,
    idle: [],
  }
}

/**
 * Only explicit coverage-backed spans may compress. Sparse event endpoints are not proof of
 * inactivity. The caller excludes active work and unknown coverage before reaching this layer.
 */
export function buildAxis(durationMs: number, provenIdle: readonly IdleSpan[]): Axis {
  if (durationMs <= 0) return linearAxis(durationMs)
  const idle: IdleSpan[] = []
  const ordered = provenIdle
    .filter((span) => Number.isFinite(span.startMs) && Number.isFinite(span.endMs))
    .map((span) => ({
      startMs: Math.max(0, span.startMs),
      endMs: Math.min(durationMs, span.endMs),
    }))
    .filter((span) => span.endMs > span.startMs)
    .sort((a, b) => a.startMs - b.startMs)
  for (const span of ordered) {
    const previous = idle.at(-1)
    if (previous && span.startMs < previous.endMs)
      previous.endMs = Math.max(previous.endMs, span.endMs)
    else idle.push({ ...span })
  }
  const longIdle = idle.filter((span) => span.endMs - span.startMs >= IDLE_MIN_MS)
  if (longIdle.length === 0) return linearAxis(durationMs)

  const shown = Math.max(IDLE_SHOWN_MIN_MS, durationMs * IDLE_SHOWN_SHARE)
  const pieces: Piece[] = []
  let cursor = 0
  let visible = 0
  const push = (start: number, end: number, length: number) => {
    pieces.push({ start, end, shownStart: visible, shownEnd: visible + length })
    visible += length
    cursor = end
  }
  for (const span of longIdle) {
    if (span.startMs > cursor) push(cursor, span.startMs, span.startMs - cursor)
    push(span.startMs, span.endMs, Math.min(shown, span.endMs - span.startMs))
  }
  if (durationMs > cursor) push(cursor, durationMs, durationMs - cursor)
  const total = visible

  return {
    idle: longIdle,
    place: (elapsed) => {
      const at = Math.max(0, Math.min(durationMs, elapsed))
      const piece = pieces[findPiece(pieces, at, "end")]!
      const share = piece.end === piece.start ? 0 : (at - piece.start) / (piece.end - piece.start)
      const shownAt = piece.shownStart + share * (piece.shownEnd - piece.shownStart)
      return Math.max(0, Math.min(100, (shownAt / total) * 100))
    },
    elapsed: (percent) => {
      const at = (Math.max(0, Math.min(100, percent)) * total) / 100
      const piece = pieces[findPiece(pieces, at, "shownEnd")]!
      const share = (at - piece.shownStart) / (piece.shownEnd - piece.shownStart)
      return piece.start + share * (piece.end - piece.start)
    },
  }
}

function findPiece(pieces: Piece[], at: number, end: "end" | "shownEnd") {
  let low = 0
  let high = pieces.length - 1
  while (low < high) {
    const middle = (low + high) >>> 1
    if (pieces[middle]![end] < at) low = middle + 1
    else high = middle
  }
  return low
}
