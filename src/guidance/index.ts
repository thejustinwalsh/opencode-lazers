import fallowConfig from "./fallow-config.md" with { type: "text" }
import fallowSuppressions from "./fallow-suppressions.md" with { type: "text" }
import integrationReview from "./integration-review.md" with { type: "text" }
import planningBrainstorm from "./planning-brainstorm.md" with { type: "text" }
import planningDraft from "./planning-draft.md" with { type: "text" }
import planningResolve from "./planning-resolve.md" with { type: "text" }
import planningShow from "./planning-show.md" with { type: "text" }
import projectSetup from "./project-setup.md" with { type: "text" }
import recoveryBundle from "./recovery-bundle.md" with { type: "text" }
import recoveryControls from "./recovery-controls.md" with { type: "text" }
import scopeDivergence from "./scope-divergence.md" with { type: "text" }
import takeover from "./takeover.md" with { type: "text" }
import workerConcerns from "./worker-concerns.md" with { type: "text" }
import workerTakeoverNotice from "./worker-takeover-notice.md" with { type: "text" }
import type { Database } from "bun:sqlite"
import type { TaskRepository } from "../storage.ts"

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
  "planning-resolve": planningResolve,
  "planning-show": planningShow,
  "project-setup": projectSetup,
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
      delivered_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, topic, scope)
    );
    CREATE INDEX IF NOT EXISTS guidance_deliveries_session
      ON guidance_deliveries(session_id);
  `)
}

export type GuidanceStorage = Pick<TaskRepository, "read" | "atomic">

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

  constructor(private readonly repository?: GuidanceStorage) {}

  private key(topic: RunbookTopic, scope: string): string {
    return `${topic}\u0000${scope}`
  }

  has(sessionID: string, topic: RunbookTopic, scope = ""): boolean {
    const key = this.key(topic, scope)
    if (!this.repository) return this.seen.get(sessionID)?.has(key) ?? false
    const found = this.repository.read((db) =>
      db
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guidance_deliveries'")
        .get()
        ? db
            .query<{ present: number }, [string, string, string]>(
              "SELECT 1 AS present FROM guidance_deliveries WHERE session_id=? AND topic=? AND scope=?",
            )
            .get(sessionID, topic, scope)
        : undefined,
    )
    return Boolean(found)
  }

  record(sessionID: string, topic: RunbookTopic, scope = ""): void {
    const key = this.key(topic, scope)
    if (this.repository) {
      this.repository.atomic((db) => {
        const installed = db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guidance_deliveries'")
          .get()
        if (!installed) installGuidanceSchema(db)
        db.query(
          "INSERT OR IGNORE INTO guidance_deliveries(session_id,topic,scope,delivered_at) VALUES(?,?,?,?)",
        ).run(sessionID, topic, scope, Date.now())
      })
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
    this.repository?.atomic((db) => {
      if (
        db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guidance_deliveries'")
          .get()
      )
        db.exec("DELETE FROM guidance_deliveries")
    })
  }

  /** Forget this session's delivery knowledge after a native context replacement. */
  clearSession(sessionID: string): void {
    this.seen.delete(sessionID)
    this.repository?.atomic((db) => {
      if (
        db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guidance_deliveries'")
          .get()
      )
        db.query("DELETE FROM guidance_deliveries WHERE session_id=?").run(sessionID)
    })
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

  constructor(
    private readonly sessionID: string,
    private readonly ledger: GuidanceLedger = guidanceLedger,
  ) {}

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
      this.ledger.record(this.sessionID, topic, scope)
    }
    this.pending.clear()
  }
}
