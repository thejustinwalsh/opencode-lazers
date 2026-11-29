/**
 * Bounded set of recently seen native event ids.
 *
 * One delivery skew between two streams of a process is the time one copy's event
 * loop takes to reach the next, seconds at worst (a copy that falls further behind
 * has its stream failed by the host as a slow consumer). At a sustained 100 events
 * per second, 60 s of ids is 6,000 entries.
 *
 * Measurement (`bun:jsc` heapStats after `Bun.gc(true)`, 200,000 entries of a
 * 30-character id): 418 bytes per entry for the Map slot, id and entry. Each id
 * is one entry here (locations are not tracked: one subscription carries each
 * event once). So 4 MiB holds about 10,000 ids, 100 s at 100 events per second.
 * Oldest ids are evicted; an insert is never refused. An evicted id that arrives
 * again is processed again, never lost.
 */
export const EVENT_ID_ENTRY_BYTES = 418
export const EVENT_ID_BUDGET_BYTES = 4 * 1024 * 1024

export type BoundedEventIds = {
  has(id: string): boolean
  /** Records `id`. Returns false when it was already present (a duplicate). */
  add(id: string): boolean
  readonly size: number
  readonly bytes: number
}

export function createBoundedEventIds(
  maxBytes: number = EVENT_ID_BUDGET_BYTES,
  entryBytes: number = EVENT_ID_ENTRY_BYTES,
): BoundedEventIds {
  const ids = new Map<string, true>()
  let bytes = 0
  return {
    has: (id) => ids.has(id),
    add: (id) => {
      if (ids.has(id)) return false
      ids.set(id, true)
      bytes += entryBytes
      while (bytes > maxBytes && ids.size > 1) {
        ids.delete(ids.keys().next().value!)
        bytes -= entryBytes
      }
      return true
    },
    get size() {
      return ids.size
    },
    get bytes() {
      return bytes
    },
  }
}
