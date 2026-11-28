import type { TaskRepository } from "../../storage.ts"
import type { QueueEntry } from "../../core/async-fold.ts"

const RECOVERY_BATCH = 20

/**
 * Reopen parked queue entries after a native provider changes, in bounded lexicographic pages.
 * Entries that fail again during this recovery pass are behind its cursor and retain backoff.
 */
export class QueueRecovery {
  private active = false
  private after: string

  constructor(
    private readonly repository: TaskRepository,
    private readonly table: string,
    private readonly range: readonly [string, string],
    private readonly now: () => number,
  ) {
    this.after = range[0]
  }

  begin() {
    this.active = true
    this.after = this.range[0]
  }

  fill(due: QueueEntry[], limit: number): QueueEntry[] {
    if (!this.active) return due
    const pageSize = limit - due.length
    if (pageSize <= 0) return due
    const [low, high] = this.range
    const now = this.now()
    const parked = this.repository.read((db) =>
      db
        .query<QueueEntry, [string, string, string, number, number]>(
          `SELECT ref,attempts FROM ${this.table}
           WHERE ref>=? AND ref<? AND ref>? AND next_at>? AND error IS NOT NULL
           ORDER BY ref LIMIT ?`,
        )
        .all(low, high, this.after, now, pageSize),
    )
    if (parked.length === 0) {
      this.active = false
      return due
    }
    this.repository.atomic((db) => {
      for (const entry of parked)
        db.query(
          `UPDATE ${this.table} SET next_at=0,attempts=0,error=NULL
             WHERE ref=? AND next_at>? AND error IS NOT NULL`,
        ).run(entry.ref, now)
    })
    this.after = parked.at(-1)!.ref
    if (parked.length < pageSize) this.active = false
    return [...due, ...parked]
  }
}

/**
 * Reopen a currently leased fold. The fallback also upgrades a fold object kept by an older module
 * copy, whose class does not yet expose `recoverQueued`.
 */
export function recoverFoldQueue(fold: object, table: string) {
  const current = fold as {
    recoverQueued?: () => void
    repository?: TaskRepository
    range?: readonly [string, string]
    now?: () => number
    retry?: { clear(): void; schedule(): void }
    drain?: () => Promise<void>
    closed?: boolean
  }
  if (current.recoverQueued) {
    current.recoverQueued()
    return
  }
  if (!current.repository || !current.range || !current.now || !current.retry || !current.drain)
    return

  const recovery = new QueueRecovery(current.repository, table, current.range, current.now)
  recovery.begin()
  current.retry.clear()
  const page = () => {
    if (current.closed) return
    if (recovery.fill([], RECOVERY_BATCH).length === 0) {
      current.retry!.schedule()
      return
    }
    current.retry!.clear()
    void current.drain!().finally(page)
  }
  page()
}
