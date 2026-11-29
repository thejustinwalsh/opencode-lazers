export type HighlighterState<T> = {
  pool: T | undefined
  degraded: boolean
  revision: number
}

export type HighlighterLease<T> = {
  state(): HighlighterState<T>
  subscribe(listener: (state: HighlighterState<T>) => void): () => void
  retry(): void
  release(): void
}

/** Own one shared renderer pool and replace it with readable main-thread rendering after failure. */
export function createHighlighterRecovery<T>(
  create: (onFailure: () => void) => T | undefined,
  dispose: () => void,
): { acquire(): HighlighterLease<T> } {
  let state: HighlighterState<T> = { pool: undefined, degraded: false, revision: 0 }
  let users = 0
  const listeners = new Set<(state: HighlighterState<T>) => void>()

  const publish = (pool: T | undefined, degraded: boolean) => {
    state = { pool, degraded, revision: state.revision + 1 }
    for (const listener of [...listeners]) listener(state)
  }

  const dropPool = (expected: T) => {
    if (state.pool !== expected) return
    dispose()
    publish(undefined, true)
  }

  const start = () => {
    let candidate: T | undefined
    let failedDuringCreate = false
    try {
      candidate = create(() => {
        if (candidate) dropPool(candidate)
        else failedDuringCreate = true
      })
    } catch {
      candidate = undefined
    }
    if (!candidate || failedDuringCreate) {
      if (candidate) dispose()
      publish(undefined, true)
      return
    }
    publish(candidate, false)
  }

  const ensurePool = () => {
    if (!state.pool && !state.degraded) start()
  }

  return {
    acquire() {
      users++
      ensurePool()
      let released = false
      const ownedListeners = new Set<(state: HighlighterState<T>) => void>()
      return {
        state: () => state,
        subscribe(listener) {
          if (released) return () => {}
          listeners.add(listener)
          ownedListeners.add(listener)
          listener(state)
          return () => {
            listeners.delete(listener)
            ownedListeners.delete(listener)
          }
        },
        retry() {
          if (!released && !state.pool) {
            state = { ...state, degraded: false }
            start()
          }
        },
        release() {
          if (released) return
          released = true
          for (const listener of ownedListeners) listeners.delete(listener)
          ownedListeners.clear()
          if (--users !== 0) return
          if (state.pool) dispose()
          publish(undefined, false)
        },
      }
    },
  }
}
