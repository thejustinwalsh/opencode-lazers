import type { Database } from "bun:sqlite"
import { schemaModules } from "../database-schema.ts"
import type { TaskRepository } from "../storage.ts"

/**
 * Automata storage. Reader and lifetime of each table:
 *
 * | Table                         | Read by                              | Rows end              |
 * | ----------------------------- | ------------------------------------ | --------------------- |
 * | automata                      | panel list, due scan                 | archived, never       |
 * | automata_revisions            | panel detail, the run that used it   | with the Automata     |
 * | automata_runs                 | run history, open-run scan           | with the Automata     |
 * | automata_locations            | cleanup scan, run detail             | `removed`             |
 * | automata_location_files       | run detail, when opened              | the folder's removal  |
 * | automata_artifacts, _revisions, _chunks | panel, `lz-automata`       | with the Automata     |
 * | automata_artifact_uploads     | the pass that drops what a crash left | saved or dropped     |
 * | automata_links                | run detail                           | with the Automata     |
 *
 * `automata_runs` names one occurrence: `UNIQUE(automata_id, occurrence)` is what makes a second
 * participant's dispatch of the same due time a no-op.
 */
const MODULE = schemaModules.automata

function installAutomataTables(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS automata (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      project_directory TEXT NOT NULL, project_id TEXT NOT NULL,
      name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('artifact','architect')),
      state TEXT NOT NULL, revision INTEGER NOT NULL,
      schedule_json TEXT NOT NULL, timezone TEXT NOT NULL,
      next_due_at INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS automata_project ON automata(project_directory, name, id);
    CREATE INDEX IF NOT EXISTS automata_due ON automata(next_due_at)
      WHERE next_due_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS automata_revisions (
      automata_id TEXT NOT NULL REFERENCES automata(id), revision INTEGER NOT NULL,
      config_json TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(automata_id, revision)
    );
    CREATE TABLE IF NOT EXISTS automata_runs (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      automata_id TEXT NOT NULL REFERENCES automata(id),
      project_directory TEXT NOT NULL,
      revision INTEGER NOT NULL,
      occurrence TEXT NOT NULL,
      trigger TEXT NOT NULL CHECK(trigger IN ('scheduled','manual','retry')),
      state TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      missed INTEGER NOT NULL DEFAULT 0,
      input TEXT, retry_of TEXT, blocked_by TEXT,
      session_id TEXT NOT NULL UNIQUE, message_id TEXT NOT NULL UNIQUE,
      agent TEXT NOT NULL,
      directory TEXT,
      requested_model_json TEXT, model_json TEXT,
      attention TEXT, error TEXT, result TEXT,
      tokens_in INTEGER, tokens_out INTEGER, tokens_cache_read INTEGER,
      created_at INTEGER NOT NULL, prompted_at INTEGER, started_at INTEGER, stopped_at INTEGER,
      stopped_inputs TEXT, stopped_sessions TEXT, ended_at INTEGER,
      UNIQUE(automata_id, occurrence)
    );
    CREATE INDEX IF NOT EXISTS automata_runs_history ON automata_runs(automata_id, seq);
    CREATE INDEX IF NOT EXISTS automata_runs_open ON automata_runs(project_directory, automata_id)
      WHERE state IN ('queued','launching','running','waiting','interrupted','stopping');
    CREATE TABLE IF NOT EXISTS automata_locations (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL UNIQUE REFERENCES automata_runs(id),
      project_directory TEXT NOT NULL,
      directory TEXT NOT NULL, state TEXT NOT NULL, reason TEXT,
      created_at INTEGER NOT NULL, removed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS automata_locations_open ON automata_locations(project_directory)
      WHERE state <> 'removed';
    CREATE TABLE IF NOT EXISTS automata_location_files (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES automata_runs(id), path TEXT NOT NULL,
      UNIQUE(run_id, path)
    );
    CREATE TABLE IF NOT EXISTS automata_artifacts (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      automata_id TEXT NOT NULL REFERENCES automata(id),
      project_directory TEXT NOT NULL,
      name TEXT NOT NULL, media_type TEXT NOT NULL, task_id TEXT,
      revision INTEGER NOT NULL, bytes INTEGER NOT NULL, run_id TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(automata_id, name)
    );
    CREATE TABLE IF NOT EXISTS automata_artifact_revisions (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      artifact_id TEXT NOT NULL REFERENCES automata_artifacts(id), revision INTEGER NOT NULL,
      run_id TEXT NOT NULL, session_id TEXT NOT NULL,
      content_id TEXT NOT NULL UNIQUE,
      bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, source_path TEXT, note TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE(artifact_id, revision)
    );
    CREATE INDEX IF NOT EXISTS automata_artifact_revisions_content
      ON automata_artifact_revisions(sha256);
    CREATE INDEX IF NOT EXISTS automata_artifact_revisions_run
      ON automata_artifact_revisions(run_id);
    CREATE TABLE IF NOT EXISTS automata_artifact_chunks (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      content_id TEXT NOT NULL, ord INTEGER NOT NULL,
      content BLOB NOT NULL, UNIQUE(content_id, ord)
    );
    CREATE TABLE IF NOT EXISTS automata_artifact_uploads (
      content_id TEXT PRIMARY KEY, process_id INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS automata_links (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES automata_runs(id),
      kind TEXT NOT NULL CHECK(kind IN ('session','plan','task','planning')),
      target_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(run_id, kind, target_id)
    );
    CREATE TABLE IF NOT EXISTS automata_native_schedules (
      automata_id TEXT PRIMARY KEY REFERENCES automata(id),
      session_id TEXT NOT NULL,
      native_id TEXT UNIQUE
    );
    CREATE INDEX IF NOT EXISTS automata_links_target ON automata_links(kind, target_id);
  `)
}

const LINK = (kind: string, target: string, matchKind: string, match: string) => `
  INSERT OR IGNORE INTO automata_links(run_id, kind, target_id, created_at)
  SELECT l.run_id, '${kind}', ${target}, CAST(unixepoch('subsec') * 1000 AS INTEGER)
  FROM automata_links l WHERE l.kind = '${matchKind}' AND l.target_id = ${match};`

/**
 * What a run's sessions produced, linked in the transaction that produced it. Nothing is copied:
 * a link names the plan, task or draft plan, and its own tables keep its state and history. A
 * renewed Architect session continues the run's lineage, so its plans link too.
 */
const LINK_TRIGGERS = `
  CREATE INDEX IF NOT EXISTS planning_runs_session ON planning_runs(session_id);
  CREATE INDEX IF NOT EXISTS runner_continuations_session ON runner_continuations(session_id);
  CREATE INDEX IF NOT EXISTS runner_architect_renewals_successor
    ON runner_architect_renewals(successor_session_id);
  CREATE INDEX IF NOT EXISTS runner_plans_owner ON runner_plans(owner);
  CREATE TRIGGER IF NOT EXISTS automata_link_plan AFTER INSERT ON runner_plans BEGIN
    ${LINK("plan", "NEW.id", "session", "NEW.owner")}
  END;
  CREATE TRIGGER IF NOT EXISTS automata_link_node AFTER INSERT ON runner_nodes BEGIN
    ${LINK("task", "NEW.task_id", "plan", "NEW.plan_id")}
  END;
  CREATE TRIGGER IF NOT EXISTS automata_link_task AFTER INSERT ON tasks BEGIN
    ${LINK("task", "NEW.id", "session", "json_extract(NEW.body, '$.provenance.sessionID')")}
  END;
  CREATE TRIGGER IF NOT EXISTS automata_link_planning AFTER INSERT ON planning_plannings BEGIN
    ${LINK("planning", "NEW.id", "session", "NEW.session_id")}
  END;
  CREATE TRIGGER IF NOT EXISTS automata_link_renewal AFTER UPDATE OF state
    ON runner_architect_renewals WHEN NEW.state = 'committed' AND OLD.state <> 'committed' BEGIN
    ${LINK("session", "NEW.successor_session_id", "session", "NEW.previous_session_id")}
  END;
`

/**
 * Tables, then the link triggers. The triggers sit on other modules' tables, which a migration of
 * theirs may rebuild without them, so each start reinstalls any that are missing.
 */
export function installAutomataSchema(repository: TaskRepository): void {
  repository.installSchema("automata", MODULE.generation, MODULE.tables, installAutomataTables)
  repository.installMissing(LINK_TRIGGERS)
}
