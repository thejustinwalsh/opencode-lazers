import { realpathSync } from "node:fs"
import { databaseChanges } from "../../database-events.ts"

const CHANGED_TABLES = new Set([
  "delegated_agent_admissions",
  "lazers_settings",
  "lazers_projects",
  "lazers_project_paths",
  "runner_attempts",
  "runner_plans",
])

type Group = {
  revision: number
  listeners: Set<() => void>
  unsubscribe: () => void
}

/** One shared local wake feed per durable task database; timed fallback covers other processes. */
class DelegatedCapacityEvents {
  private groups = new Map<string, Group>()

  private group(path: string): Group {
    const key = realpathSync(path)
    let group = this.groups.get(key)
    if (group) return group
    group = { revision: 0, listeners: new Set(), unsubscribe: () => {} }
    const target = group
    target.unsubscribe = databaseChanges.subscribeTables(key, (tables) => {
      if (![...tables].some((table) => CHANGED_TABLES.has(table))) return
      target.revision++
      for (const listener of [...target.listeners]) {
        try {
          listener()
        } catch {
          // A scheduler wake must not interrupt other listeners.
        }
      }
    })
    this.groups.set(key, group)
    return group
  }

  revision(path: string) {
    return this.group(path).revision
  }

  subscribe(path: string, listener: () => void) {
    const group = this.group(path)
    group.listeners.add(listener)
    return () => {
      group.listeners.delete(listener)
      if (group.listeners.size) return
      const key = realpathSync(path)
      group.unsubscribe()
      this.groups.delete(key)
    }
  }

  wait(path: string, afterRevision: number, signal: AbortSignal, fallbackMs = 1_000) {
    const group = this.group(path)
    if (group.revision !== afterRevision) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (error?: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        unsubscribe()
        signal.removeEventListener("abort", abort)
        if (error !== undefined) reject(error)
        else resolve()
      }
      const changed = () => {
        if (group.revision !== afterRevision) finish()
      }
      const unsubscribe = this.subscribe(path, changed)
      const timer = setTimeout(() => finish(), fallbackMs)
      timer.unref?.()
      const abort = () => finish(signal.reason)
      if (signal.aborted) abort()
      else signal.addEventListener("abort", abort, { once: true })
      changed()
    })
  }
}

const key = Symbol.for("opencode-lazers.delegated-capacity-events.v1")
const host = globalThis as typeof globalThis & { [key]?: DelegatedCapacityEvents }
export const delegatedCapacityEvents = (host[key] ??= new DelegatedCapacityEvents())
