import type { Database } from "bun:sqlite"

/** Part of the existing Gambits schema, not a second resource or workflow owner. */
export function installDeliverySchema(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gambit_delivery_policy (
      project_key TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      trials INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS gambit_deliveries (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      project_key TEXT NOT NULL,
      candidate_id TEXT NOT NULL REFERENCES gambit_candidates(id),
      task_id TEXT NOT NULL,
      task_revision INTEGER NOT NULL,
      attempt_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      trigger_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      receipt_json TEXT NOT NULL,
      UNIQUE(candidate_id,task_id,task_revision,attempt_id,trigger_key)
    );
    CREATE INDEX IF NOT EXISTS gambit_deliveries_task
      ON gambit_deliveries(project_key,task_id,sequence);
    CREATE INDEX IF NOT EXISTS gambit_deliveries_project
      ON gambit_deliveries(project_key,sequence);
    CREATE INDEX IF NOT EXISTS gambit_deliveries_attempt
      ON gambit_deliveries(attempt_id,sequence);
    CREATE TABLE IF NOT EXISTS gambit_delivery_lookups (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      project_key TEXT NOT NULL,
      task_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      trigger_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      elapsed_ms REAL NOT NULL,
      result TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS gambit_delivery_lookups_task
      ON gambit_delivery_lookups(project_key,task_id,sequence);
    CREATE INDEX IF NOT EXISTS gambit_delivery_lookups_project
      ON gambit_delivery_lookups(project_key,sequence);
    CREATE TRIGGER IF NOT EXISTS gambit_delivery_immutable
      BEFORE UPDATE ON gambit_deliveries BEGIN
        SELECT RAISE(ABORT,'Gambit delivery facts are immutable');
      END;
    CREATE TRIGGER IF NOT EXISTS gambit_delivery_no_delete
      BEFORE DELETE ON gambit_deliveries BEGIN
        SELECT RAISE(ABORT,'Gambit delivery facts are immutable');
      END;
  `)
  // Required installation creates runner storage first; standalone research stores may not have it.
  if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_evidence'").get())
    db.exec(`CREATE INDEX IF NOT EXISTS gambit_evidence_links
      ON runner_evidence(plan_id,task_id,kind,created_at,id)`)
}
