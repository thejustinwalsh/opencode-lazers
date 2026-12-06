import type { Database } from "bun:sqlite"
import type { SkillMap, SkillRule } from "./skills/project-map.ts"
import { platformOf } from "./skills/platforms.ts"
import { schemaModules } from "../database-schema.ts"
import { lifecycleTransition, registerLifecycleTransitions } from "../runner/lifecycle-machines.ts"
import type { TaskRepository } from "../storage.ts"
import type { PackageInventory } from "./inventory.ts"
import type { ModelPolicy } from "../runner/schema.ts"
import { installDeliverySchema } from "./delivery/schema.ts"
import { installEvaluationSchema } from "./evaluation/schema.ts"
import { fingerprint } from "../identity.ts"
import { DeliveryPayload } from "./delivery/contract.ts"

export type GambitReviewInterval = "off" | "weekly"
export type GambitRunPurpose = "initialize" | "review"
export type GambitRunState =
  | "queued"
  | "waiting-capacity"
  | "deferred-no-parent"
  | "creating"
  | "running"
  | "cancelling"
  | "partial"
  | "failed"
  | "cancelled"
  | "completed"

export type GambitProjectSettings = {
  projectKey: string
  reviewInterval: GambitReviewInterval
  initializedAt: number | null
  nextDueAt: number | null
  parentSessionID: string | null
  updatedAt: number
}

export type GambitInventoryRow = {
  id: string
  projectKey: string
  workspaceDirectory: string
  inventoryHash: string
  sourceRevision: string | null
  sourceIdentity: "git-head" | "unavailable"
  manifestHash: string
  lockHash: string | null
  sourceHash: string
  inventory: PackageInventory
  createdAt: number
}

export type GambitRun = {
  id: string
  projectKey: string
  inventoryID: string
  purpose: GambitRunPurpose
  state: GambitRunState
  parentSessionID: string
  sessionID: string
  messageID: string
  /** New runs use the shared role-completion chart; old rows stay on legacy reply recovery. */
  completionEnabled: boolean
  capacityRequestID: string | null
  route: ModelPolicy | null
  inputHash: string
  startedAt: number
  updatedAt: number
  finishedAt: number | null
  replyText: string | null
  error: string | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
}

export type GambitCandidate = {
  id: string
  projectKey: string
  gambitID: string
  revision: number
  runID: string
  packageName: string
  packageVersion: string
  state: "candidate" | "active" | "retired"
  payload: unknown
  createdAt: number
}

type SettingsRow = {
  project_key: string
  review_interval: GambitReviewInterval
  initialized_at: number | null
  next_due_at: number | null
  parent_session_id: string | null
  updated_at: number
}
type InventoryRow = {
  id: string
  project_key: string
  workspace_directory: string
  inventory_hash: string
  source_revision: string | null
  source_identity: "git-head" | "unavailable"
  manifest_hash: string
  lock_hash: string | null
  source_hash: string
  inventory_json: string
  created_at: number
}
type RunRow = {
  id: string
  project_key: string
  inventory_id: string
  purpose: GambitRunPurpose
  state: GambitRunState
  parent_session_id: string
  session_id: string
  message_id: string
  completion_enabled: number
  capacity_request_id: string | null
  route_json: string
  input_hash: string
  started_at: number
  updated_at: number
  finished_at: number | null
  reply_text: string | null
  error: string | null
  input_tokens: number | null
  output_tokens: number | null
  cache_read_tokens: number | null
}
type CandidateRow = {
  id: string
  project_key: string
  gambit_id: string
  revision: number
  run_id: string
  package_name: string
  package_version: string
  state: "candidate" | "active" | "retired"
  payload_json: string
  created_at: number
}

const MODULE = schemaModules.gambits
const now = Date.now

function installGambitsSchema(db: Database) {
  registerLifecycleTransitions(db)
  db.exec(`
    CREATE TABLE IF NOT EXISTS gambit_project_settings (
      project_key TEXT PRIMARY KEY,
      review_interval TEXT NOT NULL CHECK(review_interval IN ('off','weekly')),
      initialized_at INTEGER,
      next_due_at INTEGER,
      parent_session_id TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gambit_skill_maps (
      checkout TEXT PRIMARY KEY, revision INTEGER NOT NULL, reviewed_at INTEGER NOT NULL, rules TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gambit_skill_workspace_hints (
      checkout TEXT NOT NULL, member TEXT NOT NULL, paths TEXT NOT NULL, PRIMARY KEY(checkout,member)
    );
    CREATE TABLE IF NOT EXISTS gambit_inventories (
      id TEXT PRIMARY KEY,
      project_key TEXT NOT NULL,
      workspace_directory TEXT NOT NULL,
      inventory_hash TEXT NOT NULL,
      source_revision TEXT,
      source_identity TEXT NOT NULL CHECK(source_identity IN ('git-head','unavailable')),
      manifest_hash TEXT NOT NULL,
      lock_hash TEXT,
      source_hash TEXT NOT NULL,
      inventory_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(project_key,workspace_directory,inventory_hash)
    );
    CREATE INDEX IF NOT EXISTS gambit_inventories_latest
      ON gambit_inventories(project_key,workspace_directory,created_at DESC);
    CREATE TABLE IF NOT EXISTS gambit_builder_runs (
      id TEXT PRIMARY KEY,
      project_key TEXT NOT NULL,
      inventory_id TEXT NOT NULL REFERENCES gambit_inventories(id),
      purpose TEXT NOT NULL CHECK(purpose IN ('initialize','review')),
      state TEXT NOT NULL CHECK(state IN (
        'queued','waiting-capacity','deferred-no-parent','creating','running',
        'cancelling','partial','failed','cancelled','completed'
      )),
      parent_session_id TEXT NOT NULL,
      session_id TEXT NOT NULL UNIQUE,
      message_id TEXT NOT NULL,
      capacity_request_id TEXT,
      route_json TEXT NOT NULL,
      input_hash TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER,
      reply_text TEXT,
      error TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cache_read_tokens INTEGER
    );
    CREATE INDEX IF NOT EXISTS gambit_builder_runs_project
      ON gambit_builder_runs(project_key,started_at DESC);
    CREATE INDEX IF NOT EXISTS gambit_builder_runs_open
      ON gambit_builder_runs(project_key,state,updated_at);
    CREATE TABLE IF NOT EXISTS gambit_run_transitions (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES gambit_builder_runs(id),
      from_state TEXT,
      to_state TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS gambit_run_transitions_run
      ON gambit_run_transitions(run_id,sequence);
    CREATE TABLE IF NOT EXISTS gambit_run_selections (
      run_id TEXT NOT NULL REFERENCES gambit_builder_runs(id),
      package_name TEXT NOT NULL,
      package_version TEXT NOT NULL,
      reason TEXT NOT NULL,
      PRIMARY KEY(run_id,package_name,package_version)
    );
    CREATE TABLE IF NOT EXISTS gambit_candidates (
      id TEXT PRIMARY KEY,
      project_key TEXT NOT NULL,
      gambit_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision > 0),
      run_id TEXT NOT NULL REFERENCES gambit_builder_runs(id),
      package_name TEXT NOT NULL,
      package_version TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('candidate','active','retired')),
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(project_key,gambit_id,revision)
    );
    CREATE INDEX IF NOT EXISTS gambit_candidates_scope
      ON gambit_candidates(project_key,package_name,package_version,state);
    CREATE UNIQUE INDEX IF NOT EXISTS gambit_candidates_run_gambit
      ON gambit_candidates(run_id,gambit_id);
      CREATE TRIGGER IF NOT EXISTS gambit_candidate_immutable
      BEFORE UPDATE OF project_key,gambit_id,revision,run_id,package_name,package_version,payload_json,created_at
      ON gambit_candidates BEGIN
        SELECT RAISE(ABORT,'Gambit revision facts are immutable');
      END;
    CREATE TRIGGER IF NOT EXISTS gambit_candidate_no_delete
      BEFORE DELETE ON gambit_candidates BEGIN
        SELECT RAISE(ABORT,'Gambit revision facts are immutable');
      END;
  `)
  const columns = new Set(
    db
      .query<{ name: string }, []>("PRAGMA table_info(gambit_builder_runs)")
      .all()
      .map((column) => column.name),
  )
  if (!columns.has("completion_enabled"))
    db.exec(
      "ALTER TABLE gambit_builder_runs ADD COLUMN completion_enabled INTEGER NOT NULL DEFAULT 0",
    )
  installDeliverySchema(db)
  installEvaluationSchema(db)
  void MODULE
}

const settingsOf = (
  row: SettingsRow | null | undefined,
  projectKey: string,
): GambitProjectSettings =>
  row
    ? {
        projectKey: row.project_key,
        reviewInterval: row.review_interval,
        initializedAt: row.initialized_at,
        nextDueAt: row.next_due_at,
        parentSessionID: row.parent_session_id,
        updatedAt: row.updated_at,
      }
    : {
        projectKey,
        reviewInterval: "off",
        initializedAt: null,
        nextDueAt: null,
        parentSessionID: null,
        updatedAt: 0,
      }

const inventoryOf = (row: InventoryRow): GambitInventoryRow => ({
  id: row.id,
  projectKey: row.project_key,
  workspaceDirectory: row.workspace_directory,
  inventoryHash: row.inventory_hash,
  sourceRevision: row.source_revision,
  sourceIdentity: row.source_identity,
  manifestHash: row.manifest_hash,
  lockHash: row.lock_hash,
  sourceHash: row.source_hash,
  inventory: JSON.parse(row.inventory_json) as PackageInventory,
  createdAt: row.created_at,
})

const runOf = (row: RunRow): GambitRun => ({
  id: row.id,
  projectKey: row.project_key,
  inventoryID: row.inventory_id,
  purpose: row.purpose,
  state: row.state,
  parentSessionID: row.parent_session_id,
  sessionID: row.session_id,
  messageID: row.message_id,
  completionEnabled: row.completion_enabled === 1,
  capacityRequestID: row.capacity_request_id,
  route: JSON.parse(row.route_json) as ModelPolicy | null,
  inputHash: row.input_hash,
  startedAt: row.started_at,
  updatedAt: row.updated_at,
  finishedAt: row.finished_at,
  replyText: row.reply_text,
  error: row.error,
  inputTokens: row.input_tokens,
  outputTokens: row.output_tokens,
  cacheReadTokens: row.cache_read_tokens,
})

const candidateOf = (row: CandidateRow): GambitCandidate => ({
  id: row.id,
  projectKey: row.project_key,
  gambitID: row.gambit_id,
  revision: row.revision,
  runID: row.run_id,
  packageName: row.package_name,
  packageVersion: row.package_version,
  state: row.state,
  payload: JSON.parse(row.payload_json) as unknown,
  createdAt: row.created_at,
})

export class GambitStore {
  constructor(private readonly repository: TaskRepository) {
    repository.installSchema("gambits", MODULE.generation, MODULE.tables, installGambitsSchema)
  }

  skillReviewDue() {
    const row = this.repository.read((db) =>
      db
        .query<{ reviewed_at: number }, [string]>(
          "SELECT reviewed_at FROM gambit_skill_maps WHERE checkout=?",
        )
        .get(this.repository.projectDirectory),
    )
    return !row || Date.now() - row.reviewed_at >= 30 * 86400000
  }

  skillMap(): SkillMap | null {
    const row = this.repository.read((db) =>
      db
        .query<{ revision: number; reviewed_at: number; rules: string }, [string]>(
          "SELECT revision,reviewed_at,rules FROM gambit_skill_maps WHERE checkout=?",
        )
        .get(this.repository.projectDirectory),
    )
    return row
      ? { revision: row.revision, reviewedAt: row.reviewed_at, rules: JSON.parse(row.rules) }
      : null
  }

  saveSkillMap(expectedRevision: number, rules: SkillRule[]) {
    return this.repository.atomic((db) => {
      const checkout = this.repository.projectDirectory
      const reviewedAt = Date.now()
      const json = JSON.stringify(rules)
      const updated =
        expectedRevision === 0
          ? db
              .query(
                "INSERT OR IGNORE INTO gambit_skill_maps(checkout,revision,reviewed_at,rules) VALUES(?,1,?,?)",
              )
              .run(checkout, reviewedAt, json)
          : db
              .query(
                "UPDATE gambit_skill_maps SET revision=revision+1, reviewed_at=?, rules=? WHERE checkout=? AND revision=?",
              )
              .run(reviewedAt, json, checkout, expectedRevision)
      return updated.changes === 1
    })
  }

  settings(projectKey: string): GambitProjectSettings {
    return this.repository.read((db) =>
      settingsOf(
        db
          .query<SettingsRow, [string]>(
            `SELECT project_key,review_interval,initialized_at,next_due_at,parent_session_id,updated_at
             FROM gambit_project_settings WHERE project_key=? LIMIT 1`,
          )
          .get(projectKey),
        projectKey,
      ),
    )
  }

  setSettings(
    projectKey: string,
    patch: Partial<Omit<GambitProjectSettings, "projectKey" | "updatedAt">>,
  ): GambitProjectSettings {
    const current = this.settings(projectKey)
    const next = { ...current, ...patch, updatedAt: now() }
    this.repository.atomic((db) => {
      db.query(
        `INSERT INTO gambit_project_settings
           (project_key,review_interval,initialized_at,next_due_at,parent_session_id,updated_at)
         VALUES(?,?,?,?,?,?)
         ON CONFLICT(project_key) DO UPDATE SET
           review_interval=excluded.review_interval,
           initialized_at=excluded.initialized_at,next_due_at=excluded.next_due_at,
           parent_session_id=excluded.parent_session_id,updated_at=excluded.updated_at`,
      ).run(
        projectKey,
        next.reviewInterval,
        next.initializedAt,
        next.nextDueAt,
        next.parentSessionID,
        next.updatedAt,
      )
    })
    return next
  }

  skillHints(checkout: string, member: string): string[] {
    return this.repository.read((db) => {
      const row = db
        .query<{ paths: string }, [string, string]>(
          "SELECT paths FROM gambit_skill_workspace_hints WHERE checkout=? AND member=?",
        )
        .get(checkout, member)
      return row ? JSON.parse(row.paths) : []
    })
  }

  saveInventory(projectKey: string, inventory: PackageInventory): GambitInventoryRow {
    const id = crypto.randomUUID()
    const createdAt = now()
    this.repository.atomic((db) => {
      const hints = new Map<string, Map<string, string>>()
      for (const entry of inventory.packages) {
        const platform = platformOf(entry.name)
        const location = entry.locations.find((l) => l.sourceClass === "product")
        if (!location || !platform || platform === "react") continue
        const members = hints.get(entry.workspace) ?? new Map()
        if (!members.has(platform)) members.set(platform, location.path)
        hints.set(entry.workspace, members)
      }
      db.query(
        "DELETE FROM gambit_skill_workspace_hints WHERE checkout=? AND member NOT IN (SELECT value FROM json_each(?))",
      ).run(inventory.workspaceDirectory, JSON.stringify([...hints.keys()]))
      for (const [member, paths] of hints)
        db.query(
          "INSERT INTO gambit_skill_workspace_hints(checkout,member,paths) VALUES(?,?,?) ON CONFLICT(checkout,member) DO UPDATE SET paths=excluded.paths WHERE paths<>excluded.paths",
        ).run(inventory.workspaceDirectory, member, JSON.stringify([...new Set(paths.values())]))
      const existing = db
        .query<InventoryRow, [string, string, string]>(
          `SELECT id,project_key,workspace_directory,inventory_hash,source_revision,source_identity,
                  manifest_hash,lock_hash,source_hash,inventory_json,created_at
           FROM gambit_inventories
           WHERE project_key=? AND workspace_directory=? AND inventory_hash=? LIMIT 1`,
        )
        .get(projectKey, inventory.workspaceDirectory, inventory.inventoryHash)
      if (existing) return
      db.query(
        `INSERT INTO gambit_inventories
          (id,project_key,workspace_directory,inventory_hash,source_revision,source_identity,
           manifest_hash,lock_hash,source_hash,inventory_json,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        id,
        projectKey,
        inventory.workspaceDirectory,
        inventory.inventoryHash,
        inventory.sourceRevision,
        inventory.sourceIdentity,
        inventory.manifestHash,
        inventory.lockHash,
        inventory.sourceHash,
        JSON.stringify(inventory),
        createdAt,
      )
    })
    return this.repository.read((db) => {
      const row = db
        .query<InventoryRow, [string, string, string]>(
          `SELECT id,project_key,workspace_directory,inventory_hash,source_revision,source_identity,
                  manifest_hash,lock_hash,source_hash,inventory_json,created_at
           FROM gambit_inventories
           WHERE project_key=? AND workspace_directory=? AND inventory_hash=? LIMIT 1`,
        )
        .get(projectKey, inventory.workspaceDirectory, inventory.inventoryHash)
      if (!row) throw new Error("Gambit inventory was not stored")
      return inventoryOf(row)
    })
  }

  inventory(id: string): GambitInventoryRow | undefined {
    return this.repository.read((db) => {
      const row = db
        .query<InventoryRow, [string]>(
          `SELECT id,project_key,workspace_directory,inventory_hash,source_revision,source_identity,
                  manifest_hash,lock_hash,source_hash,inventory_json,created_at
           FROM gambit_inventories WHERE id=? LIMIT 1`,
        )
        .get(id)
      return row ? inventoryOf(row) : undefined
    })
  }

  latestInventory(projectKey: string, workspaceDirectory?: string): GambitInventoryRow | undefined {
    return this.repository.read((db) => {
      const row = workspaceDirectory
        ? db
            .query<InventoryRow, [string, string]>(
              `SELECT id,project_key,workspace_directory,inventory_hash,source_revision,source_identity,
                      manifest_hash,lock_hash,source_hash,inventory_json,created_at
               FROM gambit_inventories
               WHERE project_key=? AND workspace_directory=? ORDER BY created_at DESC,rowid DESC LIMIT 1`,
            )
            .get(projectKey, workspaceDirectory)
        : db
            .query<InventoryRow, [string]>(
              `SELECT id,project_key,workspace_directory,inventory_hash,source_revision,source_identity,
                      manifest_hash,lock_hash,source_hash,inventory_json,created_at
               FROM gambit_inventories WHERE project_key=? ORDER BY created_at DESC,rowid DESC LIMIT 1`,
            )
            .get(projectKey)
      return row ? inventoryOf(row) : undefined
    })
  }

  createRun(input: {
    id?: string
    projectKey: string
    inventoryID: string
    purpose: GambitRunPurpose
    parentSessionID: string
    sessionID: string
    messageID: string
    route: ModelPolicy | null
    inputHash: string
    completionEnabled?: boolean
    inventorySpan?: { startedAt: number; endedAt: number } | null
    at?: number
  }): GambitRun {
    const id = input.id ?? crypto.randomUUID()
    const at = input.at ?? now()
    this.repository.atomic((db) => {
      const active = db
        .query<{ id: string }, [string]>(
          `SELECT id FROM gambit_builder_runs WHERE project_key=?
           AND state IN ('queued','waiting-capacity','creating','running','cancelling')
           LIMIT 1`,
        )
        .get(input.projectKey)
      if (active) throw new Error("A Gambit Builder run is already pending for this project")
      db.query(
        `INSERT INTO gambit_builder_runs
          (id,project_key,inventory_id,purpose,state,parent_session_id,session_id,message_id,
           completion_enabled,capacity_request_id,route_json,input_hash,started_at,updated_at)
         VALUES(?,?,?,?, 'queued',?,?,?,?,?,?,?,?,?)`,
      ).run(
        id,
        input.projectKey,
        input.inventoryID,
        input.purpose,
        input.parentSessionID,
        input.sessionID,
        input.messageID,
        input.completionEnabled === true ? 1 : 0,
        null,
        JSON.stringify(input.route),
        input.inputHash,
        at,
        at,
      )
      db.query(
        `INSERT INTO gambit_run_transitions(run_id,from_state,to_state,evidence_json,created_at)
         VALUES(?,NULL,'queued',?,?)`,
      ).run(
        id,
        JSON.stringify({
          purpose: input.purpose,
          inventoryID: input.inventoryID,
          inventorySpan: input.inventorySpan ?? null,
        }),
        at,
      )
    })
    return this.run(id)!
  }

  run(id: string): GambitRun | undefined {
    return this.repository.read((db) => {
      const row = db
        .query<RunRow, [string]>(
          `SELECT id,project_key,inventory_id,purpose,state,parent_session_id,session_id,message_id,
                  completion_enabled,capacity_request_id,route_json,input_hash,started_at,updated_at,finished_at,reply_text,
                  error,input_tokens,output_tokens,cache_read_tokens
           FROM gambit_builder_runs WHERE id=? LIMIT 1`,
        )
        .get(id)
      return row ? runOf(row) : undefined
    })
  }

  latestRun(projectKey: string): GambitRun | undefined {
    return this.repository.read((db) => {
      const row = db
        .query<RunRow, [string]>(
          `SELECT id,project_key,inventory_id,purpose,state,parent_session_id,session_id,message_id,
                  completion_enabled,capacity_request_id,route_json,input_hash,started_at,updated_at,finished_at,reply_text,
                  error,input_tokens,output_tokens,cache_read_tokens
           FROM gambit_builder_runs WHERE project_key=? ORDER BY started_at DESC,rowid DESC LIMIT 1`,
        )
        .get(projectKey)
      return row ? runOf(row) : undefined
    })
  }

  openRun(projectKey: string): GambitRun | undefined {
    return this.repository.read((db) => {
      const row = db
        .query<RunRow, [string]>(
          `SELECT id,project_key,inventory_id,purpose,state,parent_session_id,session_id,message_id,
                  completion_enabled,capacity_request_id,route_json,input_hash,started_at,updated_at,finished_at,reply_text,
                  error,input_tokens,output_tokens,cache_read_tokens
           FROM gambit_builder_runs WHERE project_key=?
           AND state IN ('queued','waiting-capacity','creating','running','cancelling')
           ORDER BY started_at LIMIT 1`,
        )
        .get(projectKey)
      return row ? runOf(row) : undefined
    })
  }

  moveRun(id: string, target: GambitRunState, evidence: unknown, at = now()): GambitRun {
    this.repository.atomic((db) => {
      const row = db
        .query<{ state: GambitRunState }, [string]>(
          "SELECT state FROM gambit_builder_runs WHERE id=?",
        )
        .get(id)
      if (!row) throw new Error("Gambit Builder run is missing")
      const next = lifecycleTransition("gambitRun", row.state, target)
      db.query(
        `UPDATE gambit_builder_runs SET state=?,updated_at=?,
            finished_at=CASE WHEN ? IN ('deferred-no-parent','completed','partial','failed','cancelled') THEN ? ELSE finished_at END
         WHERE id=?`,
      ).run(next, at, next, at, id)
      db.query(
        `INSERT INTO gambit_run_transitions(run_id,from_state,to_state,evidence_json,created_at)
         VALUES(?,?,?,?,?)`,
      ).run(id, row.state, next, JSON.stringify(evidence ?? null), at)
    })
    return this.run(id)!
  }

  patchRun(
    id: string,
    patch: Partial<
      Pick<
        GambitRun,
        | "capacityRequestID"
        | "parentSessionID"
        | "messageID"
        | "replyText"
        | "error"
        | "inputTokens"
        | "outputTokens"
        | "cacheReadTokens"
      >
    >,
    at = now(),
  ) {
    this.repository.atomic((db) => {
      const current = db
        .query<RunRow, [string]>(
          `SELECT id,project_key,inventory_id,purpose,state,parent_session_id,session_id,message_id,
                  completion_enabled,capacity_request_id,route_json,input_hash,started_at,updated_at,finished_at,reply_text,
                  error,input_tokens,output_tokens,cache_read_tokens
           FROM gambit_builder_runs WHERE id=? LIMIT 1`,
        )
        .get(id)
      if (!current) throw new Error("Gambit Builder run is missing")
      db.query(
        `UPDATE gambit_builder_runs SET
           capacity_request_id=?,parent_session_id=?,message_id=?,reply_text=?,error=?,input_tokens=?,
           output_tokens=?,cache_read_tokens=?,updated_at=?
         WHERE id=?`,
      ).run(
        patch.capacityRequestID === undefined
          ? current.capacity_request_id
          : patch.capacityRequestID,
        patch.parentSessionID ?? current.parent_session_id,
        patch.messageID ?? current.message_id,
        patch.replyText === undefined ? current.reply_text : patch.replyText,
        patch.error === undefined ? current.error : patch.error,
        patch.inputTokens === undefined ? current.input_tokens : patch.inputTokens,
        patch.outputTokens === undefined ? current.output_tokens : patch.outputTokens,
        patch.cacheReadTokens === undefined ? current.cache_read_tokens : patch.cacheReadTokens,
        at,
        id,
      )
    })
  }

  addSelection(input: {
    runID: string
    packageName: string
    packageVersion: string
    reason: string
  }) {
    this.repository.atomic((db) =>
      db
        .query(
          `INSERT INTO gambit_run_selections(run_id,package_name,package_version,reason)
         VALUES(?,?,?,?) ON CONFLICT(run_id,package_name,package_version)
         DO UPDATE SET reason=excluded.reason`,
        )
        .run(input.runID, input.packageName, input.packageVersion, input.reason),
    )
  }

  selections(runID: string, limit = 250) {
    return this.repository.read((db) =>
      db
        .query<{ package_name: string; package_version: string; reason: string }, [string, number]>(
          `SELECT package_name,package_version,reason FROM gambit_run_selections
           WHERE run_id=? ORDER BY package_name LIMIT ?`,
        )
        .all(runID, Math.max(1, Math.min(500, limit)))
        .map((row) => ({
          packageName: row.package_name,
          packageVersion: row.package_version,
          reason: row.reason,
        })),
    )
  }

  addCandidate(input: {
    projectKey: string
    gambitID: string
    runID: string
    packageName: string
    packageVersion: string
    payload: unknown
    at?: number
  }): GambitCandidate {
    if (!/^[a-z0-9][a-z0-9._-]{0,119}$/i.test(input.gambitID))
      throw new Error("Gambit id must be a short stable identifier")
    const at = input.at ?? now()
    const id = crypto.randomUUID()
    let storedID: string = id
    this.repository.atomic((db) => {
      const existing = db
        .query<{ id: string }, [string, string]>(
          "SELECT id FROM gambit_candidates WHERE run_id=? AND gambit_id=?",
        )
        .get(input.runID, input.gambitID)
      if (existing) {
        storedID = existing.id
        return
      }
      const previous = db
        .query<{ id: string; payload_json: string }, [string, string]>(
          `SELECT id,payload_json FROM gambit_candidates WHERE project_key=? AND gambit_id=?
         ORDER BY revision DESC LIMIT 1`,
        )
        .get(input.projectKey, input.gambitID)
      const incoming = DeliveryPayload.safeParse(input.payload)
      const prior = previous && DeliveryPayload.safeParse(JSON.parse(previous.payload_json))
      if (
        incoming.success &&
        prior?.success &&
        fingerprint({
          applicability: incoming.data.applicability,
          guidance: incoming.data.guidance,
        }) ===
          fingerprint({ applicability: prior.data.applicability, guidance: prior.data.guidance })
      ) {
        storedID = previous!.id
        return
      }
      const revision =
        (db
          .query<{ revision: number }, [string, string]>(
            "SELECT MAX(revision) AS revision FROM gambit_candidates WHERE project_key=? AND gambit_id=?",
          )
          .get(input.projectKey, input.gambitID)?.revision ?? 0) + 1
      db.query(
        `INSERT INTO gambit_candidates
          (id,project_key,gambit_id,revision,run_id,package_name,package_version,state,payload_json,created_at)
         VALUES(?,?,?,?,?,?,?,'candidate',?,?)`,
      ).run(
        id,
        input.projectKey,
        input.gambitID,
        revision,
        input.runID,
        input.packageName,
        input.packageVersion,
        JSON.stringify(input.payload),
        at,
      )
    })
    return this.candidate(storedID)!
  }

  candidate(id: string): GambitCandidate | undefined {
    return this.repository.read((db) => {
      const row = db
        .query<CandidateRow, [string]>(
          `SELECT id,project_key,gambit_id,revision,run_id,package_name,package_version,state,
                  payload_json,created_at
           FROM gambit_candidates WHERE id=? LIMIT 1`,
        )
        .get(id)
      return row ? candidateOf(row) : undefined
    })
  }

  runCandidateCount(runID: string) {
    return this.repository.read(
      (db) =>
        db
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM gambit_candidates WHERE run_id=?",
          )
          .get(runID)!.count,
    )
  }

  candidates(projectKey: string, limit = 100) {
    return this.repository.read((db) =>
      db
        .query<CandidateRow, [string, number]>(
          `SELECT id,project_key,gambit_id,revision,run_id,package_name,package_version,state,
                  payload_json,created_at
           FROM gambit_candidates WHERE project_key=?
           ORDER BY created_at DESC,revision DESC LIMIT ?`,
        )
        .all(projectKey, Math.max(1, Math.min(500, limit)))
        .map(candidateOf),
    )
  }

  latestTransitions(projectKey: string, limit = 20) {
    return this.repository.read((db) =>
      db
        .query<
          {
            run_id: string
            from_state: string | null
            to_state: string
            evidence_json: string
            created_at: number
          },
          [string, number]
        >(
          `SELECT t.run_id,t.from_state,t.to_state,t.evidence_json,t.created_at
           FROM gambit_run_transitions t JOIN gambit_builder_runs r ON r.id=t.run_id
           WHERE r.project_key=? ORDER BY t.sequence DESC LIMIT ?`,
        )
        .all(projectKey, Math.max(1, Math.min(100, limit)))
        .map((row) => ({
          runID: row.run_id,
          from: row.from_state,
          to: row.to_state,
          evidence: JSON.parse(row.evidence_json) as unknown,
          at: row.created_at,
        })),
    )
  }
}
