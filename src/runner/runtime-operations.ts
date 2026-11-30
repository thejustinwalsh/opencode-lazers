/**
 * Public runtime operations that cross awaits (Start, plan submission) and touch the store
 * after each one. The runtime owns them: `close()` refuses new ones and waits until every
 * admitted one settles, so a caller that closes the store after `stop()` can never be followed
 * by a late read or write that reopens it.
 *
 * ```ts
 * const operations = new RuntimeOperations()
 * operations.run(() => startTaskNow(input)) // rejects once closed
 * await operations.close() // after this, no admitted operation is still running
 * repository.close()
 * ```
 */
export class RuntimeOperations {
  private readonly pending = new Set<Promise<unknown>>()
  private closed = false

  run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Task runtime is stopped"))
    const running = operation()
    this.pending.add(running)
    const settle = () => this.pending.delete(running)
    running.then(settle, settle)
    return running
  }

  /** Refuse new operations and wait for the admitted ones; their outcomes stay with their callers. */
  async close(): Promise<void> {
    this.closed = true
    while (this.pending.size > 0) await Promise.allSettled([...this.pending])
  }
}
