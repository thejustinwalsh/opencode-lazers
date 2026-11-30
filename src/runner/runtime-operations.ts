/**
 * Public runtime operations that cross awaits (Start, plan submission) and touch the store
 * after each one. The runtime's stopped flag owns admission; this helper only tracks promises
 * so shutdown can drain admitted operations before closing the repository. It introduces no
 * second lifecycle or scheduler.
 */
export class RuntimeOperations {
  private readonly pending = new Set<Promise<unknown>>()

  constructor(private readonly isStopped: () => boolean) {}

  run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.isStopped()) return Promise.reject(new Error("Task runtime is stopped"))
    const running = operation()
    this.pending.add(running)
    const settle = () => this.pending.delete(running)
    running.then(settle, settle)
    return running
  }

  /** After the runtime stops admission, wait for operations; outcomes stay with their callers. */
  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending])
  }
}
