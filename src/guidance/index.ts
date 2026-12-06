import fallowConfig from "./fallow-config.md" with { type: "text" }
import fallowSuppressions from "./fallow-suppressions.md" with { type: "text" }
import integrationReview from "./integration-review.md" with { type: "text" }
import planningBrainstorm from "./planning-brainstorm.md" with { type: "text" }
import planningDraft from "./planning-draft.md" with { type: "text" }
import planningGithub from "./planning-github.md" with { type: "text" }
import planningResolve from "./planning-resolve.md" with { type: "text" }
import planningShow from "./planning-show.md" with { type: "text" }
import projectSkills from "./project-skills.md" with { type: "text" }
import projectSetup from "./project-setup.md" with { type: "text" }
import recoveryBundle from "./recovery-bundle.md" with { type: "text" }
import recoveryControls from "./recovery-controls.md" with { type: "text" }
import scopeDivergence from "./scope-divergence.md" with { type: "text" }
import takeover from "./takeover.md" with { type: "text" }
import workerConcerns from "./worker-concerns.md" with { type: "text" }
import workerTakeoverNotice from "./worker-takeover-notice.md" with { type: "text" }
import type { Database } from "bun:sqlite"
import type { TaskRepository } from "../storage.ts"
import type { HostMessageClient } from "../core/host-messages.ts"

/**
 * Situational guidance. Each runbook is one markdown file in this folder, rendered into the notice
 * or tool result that opens its situation, so it is in context when it is needed and not in the
 * standing prompt of every request. Text only: guidance adds no state, hold or gate.
 */
export const runbooks = {
  "fallow-config": fallowConfig,
  "fallow-suppressions": fallowSuppressions,
  "integration-review": integrationReview,
  "planning-brainstorm": planningBrainstorm,
  "planning-draft": planningDraft,
  "planning-github": planningGithub,
  "planning-resolve": planningResolve,
  "planning-show": planningShow,
  "project-setup": projectSetup,
  "project-skills": projectSkills,
  "recovery-bundle": recoveryBundle,
  "recovery-controls": recoveryControls,
  "scope-divergence": scopeDivergence,
  takeover,
  "worker-concerns": workerConcerns,
  "worker-takeover-notice": workerTakeoverNotice,
} as const

export type RunbookTopic = keyof typeof runbooks

/** The runbook's text, trimmed of its file's trailing newline. */
export function runbook(topic: RunbookTopic): string {
  return runbooks[topic].trim()
}

/** How an Architect reads a runbook again after it was delivered once; only for once-per-scope topics. */
const retrieval = {
  "fallow-config": '`lz-fallow-config` with `mode: "guide"`',
  "fallow-suppressions": '`lz-fallow-config` with `mode: "guide", topic: "suppressions"`',
  "planning-brainstorm": '`lz-plan-draft` with `action: "guide", topic: "brainstorm"`',
  "planning-draft": '`lz-plan-draft` with `action: "guide", topic: "draft"`',
  "planning-resolve": '`lz-plan-draft` with `action: "guide", topic: "resolve"`',
  "planning-show": '`lz-plan-draft` with `action: "guide", topic: "show"`',
  "project-setup": '`lz-project-profile` with `mode: "guide"`',
} as const satisfies Partial<Record<RunbookTopic, string>>

export type RetrievableTopic = keyof typeof retrieval

/** The one line that stands in for a runbook already delivered. */
export function pointer(topic: RetrievableTopic): string {
  return `(${topic} guidance was delivered earlier in this session; ${retrieval[topic]} returns it again.)`
}

/** Install the small durable delivery ledger in the project's task database. */
export function installGuidanceSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS guidance_deliveries (
      session_id TEXT NOT NULL,
      topic TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT '',
      context_generation INTEGER NOT NULL DEFAULT 0,
      delivered_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, topic, scope)
    );
    CREATE TABLE IF NOT EXISTS guidance_contexts (
      session_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL DEFAULT 0,
      boundary TEXT
    );
  `)
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(guidance_deliveries)").all()
  if (!columns.some((column) => column.name === "context_generation"))
    db.exec(
      "ALTER TABLE guidance_deliveries ADD COLUMN context_generation INTEGER NOT NULL DEFAULT 0",
    )
}

export type GuidanceStorage = Pick<TaskRepository, "read" | "atomic">
const NO_COMPACTION = "none"

/**
 * Which runbooks a session already holds, by topic and scope (a plan ID, or empty for the whole
 * session). Runtime ledgers use the project's database, so a service restart keeps delivery
 * knowledge. A native context replacement calls `clearSession` before the replacement receives
 * guidance, allowing the runbook to be delivered into that new context.
 *
 * Delivery knowledge is durable metadata, not host session state. The optional repository is the
 * project's existing task database; tests and pure renderers can still use the in-memory default.
 */
export class GuidanceLedger {
  private readonly seen = new Map<string, Set<string>>()
  private readonly generations = new Map<string, number>()
  private readonly nativeBoundaries = new Map<string, string | undefined>()
  private readonly boundaryReads = new Map<string, number>()
  private readonly nativeResets = new Set<string>()
  private readonly freshBoundaries = new Set<string>()

  constructor(private readonly repository?: GuidanceStorage) {}

  private key(topic: RunbookTopic, scope: string): string {
    return `${topic}\u0000${scope}`
  }

  private nativeBoundary(sessionID: string): string | undefined {
    if (this.nativeBoundaries.has(sessionID)) return this.nativeBoundaries.get(sessionID)
    return undefined
  }

  private contextRow(
    sessionID: string,
  ): { generation: number; boundary: string | null } | undefined {
    if (!this.repository) return undefined
    try {
      return this.repository.read(
        (db) =>
          db
            .query<{ generation: number; boundary: string | null }, [string]>(
              "SELECT generation,boundary FROM guidance_contexts WHERE session_id=?",
            )
            .get(sessionID) ?? undefined,
      )
    } catch {
      return undefined
    }
  }

  /** Refresh one session immediately before a prompt or other guidance-bearing request. */
  async refreshNativeBoundary(client: HostMessageClient, sessionID: string): Promise<void> {
    const read = (this.boundaryReads.get(sessionID) ?? 0) + 1
    this.boundaryReads.set(sessionID, read)
    const before = this.contextRow(sessionID)
    try {
      const page = await client.message.list({
        sessionID: sessionID as never,
        type: "compaction",
        order: "desc",
        limit: 1,
      })
      const compaction = page.data[0] as { id?: unknown; time?: { created?: unknown } } | undefined
      const boundary =
        typeof compaction?.id === "string"
          ? compaction.id
          : compaction?.time?.created !== undefined
            ? String(compaction.time.created)
            : NO_COMPACTION
      if (this.boundaryReads.get(sessionID) !== read) return
      const after = this.contextRow(sessionID)
      if (before?.generation !== after?.generation || before?.boundary !== after?.boundary) return
      this.nativeBoundaries.set(sessionID, boundary)
      this.freshBoundaries.add(sessionID)
      this.contextGeneration(sessionID)
    } catch {
      // An unavailable native read leaves the session unknown; has() sends full guidance.
      if (this.boundaryReads.get(sessionID) === read)
        this.nativeBoundaries.set(sessionID, undefined)
    }
  }

  private reconcile(db: Database, sessionID: string): { generation: number; known: boolean } {
    const current = this.nativeBoundary(sessionID)
    const row = db
      .query<{ generation: number; boundary: string | null }, [string]>(
        "SELECT generation,boundary FROM guidance_contexts WHERE session_id=?",
      )
      .get(sessionID)
    const deliveries =
      db
        .query<{ count: number }, [string]>(
          "SELECT count(*) AS count FROM guidance_deliveries WHERE session_id=?",
        )
        .get(sessionID)?.count ?? 0
    if (current === undefined) {
      // A session with no persisted delivery is new to this ledger. Its first runbook can be
      // treated as the current context; sessions with persisted delivery remain unknown until the
      // host confirms their native boundary.
      if (!row && deliveries === 0) {
        this.nativeBoundaries.set(sessionID, NO_COMPACTION)
        db.query("INSERT INTO guidance_contexts(session_id,generation,boundary) VALUES(?,?,?)").run(
          sessionID,
          0,
          NO_COMPACTION,
        )
        return { generation: 0, known: true }
      }
      return { generation: row?.generation ?? 0, known: false }
    }
    if (!row) {
      const generation = deliveries > 0 ? 1 : 0
      db.query("INSERT INTO guidance_contexts(session_id,generation,boundary) VALUES(?,?,?)").run(
        sessionID,
        generation,
        current,
      )
      if (generation > 0)
        db.query("DELETE FROM guidance_deliveries WHERE session_id=?").run(sessionID)
      this.freshBoundaries.delete(sessionID)
      return { generation, known: true }
    }
    if (this.nativeResets.has(sessionID)) {
      db.query("UPDATE guidance_contexts SET boundary=? WHERE session_id=?").run(current, sessionID)
      this.nativeResets.delete(sessionID)
      this.freshBoundaries.delete(sessionID)
      return { generation: row.generation, known: true }
    }
    if (row.boundary === null && deliveries === 0 && this.freshBoundaries.has(sessionID)) {
      db.query("UPDATE guidance_contexts SET boundary=? WHERE session_id=?").run(current, sessionID)
      this.nativeResets.delete(sessionID)
      this.freshBoundaries.delete(sessionID)
      return { generation: row.generation, known: true }
    }
    if (row.boundary !== current) {
      // A cached boundary that differs from the database may be stale because another ledger
      // handled a native reset. Only a fresh host read may advance the row here.
      if (!this.freshBoundaries.has(sessionID)) return { generation: row.generation, known: false }
      const generation = row.generation + 1
      db.query("UPDATE guidance_contexts SET generation=?,boundary=? WHERE session_id=?").run(
        generation,
        current,
        sessionID,
      )
      db.query("DELETE FROM guidance_deliveries WHERE session_id=?").run(sessionID)
      this.freshBoundaries.delete(sessionID)
      return { generation, known: true }
    }
    this.freshBoundaries.delete(sessionID)
    return { generation: row.generation, known: true }
  }

  private cachedState(sessionID: string): { generation: number; known: boolean } | undefined {
    if (!this.repository || !this.nativeBoundaries.has(sessionID)) return undefined
    const current = this.nativeBoundaries.get(sessionID)
    const row = this.repository.read((db) =>
      db
        .query<{ generation: number; boundary: string | null }, [string]>(
          "SELECT generation,boundary FROM guidance_contexts WHERE session_id=?",
        )
        .get(sessionID),
    )
    if (current === undefined) return { generation: row?.generation ?? 0, known: false }
    if (!row || row.boundary !== current) return undefined
    return { generation: row.generation, known: true }
  }

  contextGeneration(sessionID: string): number {
    if (!this.repository) return this.generations.get(sessionID) ?? 0
    const cached = this.cachedState(sessionID)
    if (cached && !this.freshBoundaries.has(sessionID)) {
      this.generations.set(sessionID, cached.generation)
      return cached.generation
    }
    let state: { generation: number; known: boolean }
    try {
      state = this.repository.atomic((db) => {
        const table = db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guidance_contexts'")
          .get()
        if (!table) installGuidanceSchema(db)
        return this.reconcile(db, sessionID)
      })
    } catch {
      return this.generations.get(sessionID) ?? 0
    }
    this.generations.set(sessionID, state.generation)
    return state.generation
  }

  has(sessionID: string, topic: RunbookTopic, scope = ""): boolean {
    const key = this.key(topic, scope)
    if (!this.repository) return this.seen.get(sessionID)?.has(key) ?? false
    let state: { generation: number; known: boolean } | undefined = this.cachedState(sessionID)
    if (!state) {
      try {
        state = this.repository.atomic((db) => {
          const table = db
            .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guidance_contexts'")
            .get()
          if (!table) installGuidanceSchema(db)
          return this.reconcile(db, sessionID)
        })
      } catch {
        return false
      }
    }
    this.generations.set(sessionID, state.generation)
    if (!state.known) return false
    const found = this.repository.read((db) =>
      db
        .query<{ present: number }, [string, string, string, number]>(
          "SELECT 1 AS present FROM guidance_deliveries WHERE session_id=? AND topic=? AND scope=? AND context_generation=?",
        )
        .get(sessionID, topic, scope, state.generation),
    )
    return Boolean(found)
  }

  record(sessionID: string, topic: RunbookTopic, scope = "", expectedGeneration?: number): void {
    const key = this.key(topic, scope)
    if (this.repository) {
      try {
        this.repository.atomic((db) => {
          const installed = db
            .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guidance_deliveries'")
            .get()
          if (!installed) installGuidanceSchema(db)
          const state = this.reconcile(db, sessionID)
          if (expectedGeneration !== undefined && expectedGeneration !== state.generation) return
          db.query(
            "INSERT OR IGNORE INTO guidance_deliveries(session_id,topic,scope,context_generation,delivered_at) VALUES(?,?,?,?,?)",
          ).run(sessionID, topic, scope, state.generation, Date.now())
          this.generations.set(sessionID, state.generation)
        })
      } catch {
        // Persistence is advisory. A later read sends the full runbook if the write did not land.
      }
      return
    }
    const set = this.seen.get(sessionID)
    if (set?.has(key)) return
    let target = set
    if (!target) this.seen.set(sessionID, (target = new Set()))
    target.add(key)
  }

  clear(): void {
    this.seen.clear()
    this.generations.clear()
    this.nativeBoundaries.clear()
    this.boundaryReads.clear()
    this.nativeResets.clear()
    this.freshBoundaries.clear()
    this.repository?.atomic((db) => {
      if (
        db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guidance_deliveries'")
          .get()
      )
        db.exec("DELETE FROM guidance_deliveries; DELETE FROM guidance_contexts")
    })
  }

  /** Forget this session's delivery knowledge after a native context replacement. */
  clearSession(sessionID: string): void {
    this.seen.delete(sessionID)
    this.generations.set(sessionID, (this.generations.get(sessionID) ?? 0) + 1)
    this.boundaryReads.set(sessionID, (this.boundaryReads.get(sessionID) ?? 0) + 1)
    this.nativeBoundaries.set(sessionID, undefined)
    this.nativeResets.add(sessionID)
    this.freshBoundaries.delete(sessionID)
    try {
      this.repository?.atomic((db) => {
        const table = db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guidance_contexts'")
          .get()
        if (!table) installGuidanceSchema(db)
        const current =
          db
            .query<{ generation: number }, [string]>(
              "SELECT generation FROM guidance_contexts WHERE session_id=?",
            )
            .get(sessionID)?.generation ?? 0
        const generation = current + 1
        db.query(
          "INSERT INTO guidance_contexts(session_id,generation,boundary) VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET generation=excluded.generation,boundary=excluded.boundary",
        ).run(sessionID, generation, null)
        db.query("DELETE FROM guidance_deliveries WHERE session_id=?").run(sessionID)
        this.generations.set(sessionID, generation)
      })
    } catch {
      // A failed boundary write cannot block the native event stream.
    }
  }
}

export const guidanceLedger = new GuidanceLedger()

const repositoryLedgers = new WeakMap<object, GuidanceLedger>()

/** Return the process-local facade for the durable ledger belonging to a project repository. */
export function guidanceLedgerFor(repository: GuidanceStorage): GuidanceLedger {
  const key = repository as object
  let ledger = repositoryLedgers.get(key)
  if (!ledger) {
    ledger = new GuidanceLedger(repository)
    repositoryLedgers.set(key, ledger)
  }
  return ledger
}

/**
 * One rendering's view of the ledger. `once` returns the runbook the first time a session sees the
 * topic in a scope and the pointer after; the claim is recorded by `commit`, called only once the
 * text reached the session, so a failed delivery sends the runbook again.
 */
export class Delivery {
  private readonly pending = new Set<string>()
  private readonly generation: number

  constructor(
    private readonly sessionID: string,
    private readonly ledger: GuidanceLedger = guidanceLedger,
  ) {
    this.generation = ledger.contextGeneration(sessionID)
  }

  once(topic: RetrievableTopic, scope = ""): string {
    const key = `${topic}\u0000${scope}`
    if (this.ledger.has(this.sessionID, topic, scope) || this.pending.has(key))
      return pointer(topic)
    this.pending.add(key)
    return runbook(topic)
  }

  commit(): void {
    for (const key of this.pending) {
      const [topic, scope] = key.split("\u0000") as [RunbookTopic, string]
      this.ledger.record(this.sessionID, topic, scope, this.generation)
    }
    this.pending.clear()
  }
}
