import { Database } from "bun:sqlite"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { realpathSync } from "node:fs"
import { loadedProjectDirectories } from "../core/registry.ts"
import { processShared } from "../core/process-shared.ts"
import { PROJECT_RECONCILIATION_INTERVAL_MS } from "../runner/scheduler-coordinator.ts"

/**
 * Wakes projects nobody has loaded. OpenCode evicts a location after an hour without session
 * events, and LAZERS' project core, its scheduler participant included, goes with it, so a daily
 * Automata would otherwise run only when a person happens to open the project.
 *
 * ```
 *   a loaded core                         no loaded core
 *   its own participant claims            this timer ── due ──► location.get(project)
 *                                           └► OpenCode boots the location ► LAZERS core ► claims
 * ```
 *
 * One timer per task database per process, on globalThis: it reads two indexed queries on a
 * connection it opens and closes, and holds no plugin context, so it outlives the last location.
 * With no Automata due anywhere there is no timer. A newer plugin generation replaces it. It ends
 * with the OpenCode process; the first LAZERS location of the next process arms it again.
 */
type Clock = {
  now(): number
  set(run: () => void, delayMs: number): unknown
  clear(handle: unknown): void
}
const systemClock: Clock = {
  now: Date.now,
  set(run, delayMs) {
    const timer = setTimeout(run, delayMs)
    // A due time never keeps a process that is otherwise done alive.
    timer.unref()
    return timer
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export type AutomataWakeDeps = {
  boot(directory: string): Promise<void>
  loaded?: () => readonly string[]
  clock?: Clock
  onError?: (error: unknown, directory: string) => void
}

function canonical(path: string) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** Projects per statement; pages repeat until one is short, so every project is reached. */
const PAGE = 500

/** Every project with work that needs a core, and when: now for an open run, else the due time. */
export function projectsToWake(path: string): { directory: string; at: number }[] {
  const db = new Database(path, { readonly: true })
  try {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='automata_runs'").get())
      return []
    const query = db.query<{ directory: string; at: number }, [string, string]>(
      `SELECT directory, min(at) AS at FROM (
         SELECT project_directory AS directory, next_due_at AS at FROM automata
           WHERE next_due_at IS NOT NULL AND project_directory>?
             AND id NOT IN(SELECT automata_id FROM automata_native_schedules WHERE native_id IS NOT NULL)
         UNION ALL
         SELECT project_directory, 0 FROM automata_runs
           WHERE state IN ('queued','launching','running','waiting','stopping')
             AND project_directory>?
       ) GROUP BY directory ORDER BY directory LIMIT ${PAGE}`,
    )
    const projects: { directory: string; at: number }[] = []
    for (;;) {
      const after = projects.at(-1)?.directory ?? ""
      const page = query.all(after, after)
      projects.push(...page)
      if (page.length < PAGE) return projects
    }
  } finally {
    db.close()
  }
}

export class AutomataWake {
  private timer: unknown
  private stopped = false
  /** Projects being booted, so a slow one is neither booted twice nor waited for by the others. */
  private readonly booting = new Map<string, Promise<void>>()
  private readonly clock: Clock
  private readonly loaded: () => readonly string[]

  constructor(
    private readonly path: string,
    private readonly deps: AutomataWakeDeps,
  ) {
    this.clock = deps.clock ?? systemClock
    this.loaded = deps.loaded ?? loadedProjectDirectories
  }

  /** Due times may have changed. */
  changed(): void {
    void this.check()
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) this.clock.clear(this.timer)
    this.timer = undefined
  }

  /** Boot what is due and unloaded, and arm the next check. Resolves once those boots ended. */
  async check(): Promise<void> {
    if (this.stopped) return
    let projects: ReturnType<typeof projectsToWake> = []
    let next = Infinity
    try {
      projects = projectsToWake(this.path)
    } catch (error) {
      // Unreadable now: look again instead of leaving every project asleep.
      next = PROJECT_RECONCILIATION_INTERVAL_MS
      this.deps.onError?.(error, this.path)
    }
    const loaded = new Set(this.loaded().map(canonical))
    const now = this.clock.now()
    const boots: Promise<void>[] = []
    for (const { directory, at } of projects) {
      const due = at <= now
      // A loaded project claims its own; its location may still be evicted before the next check.
      next = Math.min(next, due ? Infinity : at - now, PROJECT_RECONCILIATION_INTERVAL_MS)
      if (due && !loaded.has(canonical(directory))) boots.push(this.boot(directory))
    }
    this.arm(next)
    await Promise.all(boots)
  }

  private boot(directory: string): Promise<void> {
    const held = this.booting.get(directory)
    if (held) return held
    const booted = this.deps
      .boot(directory)
      .catch((error: unknown) => this.deps.onError?.(error, directory))
      .finally(() => this.booting.delete(directory))
    this.booting.set(directory, booted)
    return booted
  }

  private arm(delayMs: number) {
    if (this.timer !== undefined) this.clock.clear(this.timer)
    this.timer = undefined
    if (this.stopped || delayMs === Infinity) return
    this.timer = this.clock.set(() => {
      this.timer = undefined
      void this.check()
    }, delayMs)
  }
}

/** Boot a location in this OpenCode process: its location services load LAZERS, whose core claims. */
export async function bootLocation(directory: string) {
  const endpoint = await Service.discover()
  if (!endpoint) throw new Error(`No OpenCode service to load ${directory}`)
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  const info = await client.server.info()
  if (info.pid !== process.pid)
    throw new Error("The discovered OpenCode service is another process")
  await client.location.get({ location: { directory } })
}

type Held = { generation: string; wake: AutomataWake }

/** The process's wake for a database; a newer generation's takes over from an older one's. */
export function automataWake(
  path: string,
  generation: string,
  deps: AutomataWakeDeps,
): AutomataWake {
  const all = processShared("automata-wake.v1", () => new Map<string, Held>())
  const key = canonical(path)
  const held = all.get(key)
  if (held?.generation === generation) return held.wake
  held?.wake.stop()
  const wake = new AutomataWake(key, deps)
  all.set(key, { generation, wake })
  return wake
}
