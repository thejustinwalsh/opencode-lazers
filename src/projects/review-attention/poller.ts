import type { ReviewAttentionCandidate } from "./candidates.ts"

export type ReviewAttentionActionID = { id: string }
export type ReviewAttentionTimerDriver = {
  setTimeout(callback: () => void, delay: number): unknown
  clearTimeout(handle: unknown): void
}

type ReviewAttentionPollerOptions<Action extends ReviewAttentionActionID> = {
  signal: AbortSignal
  readSeen(): readonly string[] | undefined
  rememberSeen(ids: readonly string[]): void
  query(
    candidate: ReviewAttentionCandidate,
    signal: AbortSignal,
  ): Promise<readonly Action[] | undefined>
  notify(action: Action, candidate: ReviewAttentionCandidate): Promise<void>
  intervalMs?: number
  timers?: ReviewAttentionTimerDriver
}

const MAX_SEEN_ACTIONS = 2_000
const POLL_MS = 30_000
const timers: ReviewAttentionTimerDriver = {
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export function reviewAttentionCandidateKey(candidate: ReviewAttentionCandidate) {
  return JSON.stringify([candidate.server, candidate.project])
}

function bindingKey(candidate: ReviewAttentionCandidate) {
  return JSON.stringify([
    candidate.sessionID,
    candidate.location.directory,
    candidate.location.workspaceID ?? null,
  ])
}

function normalizeCandidates(candidates: readonly ReviewAttentionCandidate[]) {
  const byKey = new Map<string, ReviewAttentionCandidate>()
  for (const candidate of candidates) {
    const key = reviewAttentionCandidateKey(candidate)
    const previous = byKey.get(key)
    if (!previous || bindingKey(candidate).localeCompare(bindingKey(previous)) < 0)
      byKey.set(key, candidate)
  }
  return [...byKey.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, candidate]) => candidate)
}

function sameIDs(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

/** One observation per live canonical project, with durable action-ID deduplication. */
export function createReviewAttentionPoller<Action extends ReviewAttentionActionID>(
  options: ReviewAttentionPollerOptions<Action>,
) {
  const timerDriver = options.timers ?? timers
  const intervalMs = options.intervalMs ?? POLL_MS
  const stopped = new AbortController()
  const seen = new Set(options.readSeen() ?? [])
  let current: ReviewAttentionCandidate[] = []
  let timer: unknown
  let running = false
  let disposed = false
  const queued = new Set<string>()

  const currentByKey = () =>
    new Map(current.map((candidate) => [reviewAttentionCandidateKey(candidate), candidate]))
  const clearTimer = () => {
    if (timer === undefined) return
    timerDriver.clearTimeout(timer)
    timer = undefined
  }
  const refreshSeen = () => {
    for (const id of options.readSeen() ?? []) seen.add(id)
  }
  const persistSeen = () => {
    const next = [...seen].slice(-MAX_SEEN_ACTIONS)
    if (!sameIDs(next, options.readSeen() ?? [])) options.rememberSeen(next)
  }
  const isEligible = (candidate: ReviewAttentionCandidate) => {
    if (disposed || options.signal.aborted || stopped.signal.aborted) return false
    const latest = currentByKey().get(reviewAttentionCandidateKey(candidate))
    return latest !== undefined && bindingKey(latest) === bindingKey(candidate)
  }
  const poll = async (candidates: readonly ReviewAttentionCandidate[], signal: AbortSignal) => {
    refreshSeen()
    for (const candidate of candidates) {
      if (!isEligible(candidate)) continue
      let actions: readonly Action[] | undefined
      try {
        actions = await options.query(candidate, signal)
      } catch {
        if (signal.aborted) return
        continue
      }
      if (signal.aborted) return
      for (const action of actions ?? []) {
        if (seen.has(action.id) || !isEligible(candidate)) continue
        try {
          await options.notify(action, candidate)
        } catch {
          continue
        }
        seen.add(action.id)
        persistSeen()
      }
    }
  }

  const schedule = () => {
    if (disposed || current.length === 0 || timer !== undefined) return
    timer = timerDriver.setTimeout(() => {
      timer = undefined
      run(current)
    }, intervalMs)
  }
  const run = (batch: readonly ReviewAttentionCandidate[]) => {
    if (disposed || batch.length === 0) return
    clearTimer()
    if (running) {
      for (const candidate of batch) queued.add(reviewAttentionCandidateKey(candidate))
      return
    }

    const snapshot = normalizeCandidates(batch)
    if (snapshot.length === 0) return
    running = true
    const signal = AbortSignal.any([options.signal, stopped.signal])
    void poll(snapshot, signal)
      .catch(() => undefined)
      .finally(() => {
        running = false
        if (disposed) return
        if (queued.size > 0) {
          const latest = currentByKey()
          const next = [...queued]
            .map((key) => latest.get(key))
            .filter((candidate): candidate is ReviewAttentionCandidate => candidate !== undefined)
          queued.clear()
          if (next.length > 0) {
            run(next)
            return
          }
        }
        schedule()
      })
  }
  const onAbort = () => stop()
  function stop() {
    if (disposed) return
    disposed = true
    queued.clear()
    clearTimer()
    stopped.abort()
    options.signal.removeEventListener("abort", onAbort)
  }

  if (options.signal.aborted) stop()
  else options.signal.addEventListener("abort", onAbort, { once: true })

  return {
    observe(candidates: readonly ReviewAttentionCandidate[]) {
      if (disposed) return
      const previousKeys = new Set(current.map(reviewAttentionCandidateKey))
      current = normalizeCandidates(candidates)
      const added = current.filter(
        (candidate) => !previousKeys.has(reviewAttentionCandidateKey(candidate)),
      )
      if (current.length === 0) clearTimer()
      if (added.length > 0) run(added)
    },
    stop,
  }
}
