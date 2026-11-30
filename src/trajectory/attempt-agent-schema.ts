import type { Database } from "bun:sqlite"

export const ATTEMPT_AGENT_TABLE = "trajectory_attempt_agent"
export const ATTEMPT_AGENT_PROJECTION = "trajectory-attempt-agent"

// Matches attemptWorkerAgent: only an absent agent on a valid default owning plan can fall back.
const identity = `CASE WHEN json_valid(a.policy) THEN CASE
  WHEN json_type(a.policy) != 'object' THEN NULL
  WHEN json_type(a.policy,'$.agent') IS NOT NULL THEN CASE
    WHEN json_type(a.policy,'$.agent') = 'text'
      AND length(json_extract(a.policy,'$.agent')) BETWEEN 1 AND 200
      THEN json_extract(a.policy,'$.agent') END
  WHEN json_valid(p.body) THEN CASE WHEN json_type(p.body) = 'object' AND
    (json_type(p.body,'$.workerAgent') IS NULL OR json_extract(p.body,'$.workerAgent') = 'lazers-implementor')
    THEN 'lazers-implementor' END
  END END`

/** Selects a bounded set of source attempts. Triggers and backfill share the same derivation. */
export const attemptAgentRows = (where: string) => `
  SELECT a.rowid AS source_id, a.id, a.project_directory, a.task_id, a.plan_id,
    a.started_at, ${identity} AS agent_id
  FROM runner_attempts a JOIN runner_plans p ON p.id=a.plan_id AND p.project_directory=a.project_directory
  JOIN tasks t ON t.id=a.task_id AND t.project_directory=a.project_directory
  WHERE ${where}`

const insert = (where: string) => `
  INSERT INTO ${ATTEMPT_AGENT_TABLE}(source_id,id,project_directory,task_id,plan_id,started_at,agent_id)
  SELECT source_id,id,project_directory,task_id,plan_id,started_at,agent_id
  FROM (${attemptAgentRows(where)}) WHERE agent_id IS NOT NULL`

/** Called inside the owning installation transaction after runner and projection state schemas. */
export function installAttemptAgentSchema(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${ATTEMPT_AGENT_TABLE} (
      source_id INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, project_directory TEXT NOT NULL,
      task_id TEXT NOT NULL, plan_id TEXT NOT NULL, started_at INTEGER NOT NULL, agent_id TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS trajectory_attempt_agent_page
      ON ${ATTEMPT_AGENT_TABLE}(project_directory,agent_id,started_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS trajectory_attempt_agent_plan
      ON ${ATTEMPT_AGENT_TABLE}(project_directory,plan_id);
    CREATE INDEX IF NOT EXISTS trajectory_attempt_agent_task
      ON ${ATTEMPT_AGENT_TABLE}(project_directory,task_id);
    CREATE TRIGGER IF NOT EXISTS trajectory_attempt_agent_insert AFTER INSERT ON runner_attempts BEGIN
      DELETE FROM ${ATTEMPT_AGENT_TABLE} WHERE source_id=NEW.rowid OR id=NEW.id;
      ${insert("a.rowid=NEW.rowid")};
    END;
    CREATE TRIGGER IF NOT EXISTS trajectory_attempt_agent_update AFTER UPDATE OF id,policy,project_directory,task_id,plan_id,started_at ON runner_attempts BEGIN
      DELETE FROM ${ATTEMPT_AGENT_TABLE} WHERE source_id=OLD.rowid;
      ${insert("a.rowid=NEW.rowid")};
    END;
    CREATE TRIGGER IF NOT EXISTS trajectory_attempt_agent_delete AFTER DELETE ON runner_attempts BEGIN
      DELETE FROM ${ATTEMPT_AGENT_TABLE} WHERE source_id=OLD.rowid;
    END;
    CREATE TRIGGER IF NOT EXISTS trajectory_attempt_agent_plan_update AFTER UPDATE OF id,body,project_directory ON runner_plans BEGIN
      DELETE FROM ${ATTEMPT_AGENT_TABLE} WHERE plan_id=OLD.id AND project_directory=OLD.project_directory;
      ${insert("a.plan_id=NEW.id AND a.project_directory=NEW.project_directory")};
    END;
    CREATE TRIGGER IF NOT EXISTS trajectory_attempt_agent_plan_insert AFTER INSERT ON runner_plans BEGIN
      ${insert("a.plan_id=NEW.id AND a.project_directory=NEW.project_directory")};
    END;
    CREATE TRIGGER IF NOT EXISTS trajectory_attempt_agent_plan_delete AFTER DELETE ON runner_plans BEGIN
      DELETE FROM ${ATTEMPT_AGENT_TABLE} WHERE plan_id=OLD.id AND project_directory=OLD.project_directory;
    END;
    CREATE TRIGGER IF NOT EXISTS trajectory_attempt_agent_task_update AFTER UPDATE OF id,project_directory ON tasks BEGIN
      DELETE FROM ${ATTEMPT_AGENT_TABLE} WHERE task_id=OLD.id AND project_directory=OLD.project_directory;
      ${insert("a.task_id=NEW.id AND a.project_directory=NEW.project_directory")};
    END;
    CREATE TRIGGER IF NOT EXISTS trajectory_attempt_agent_task_insert AFTER INSERT ON tasks BEGIN
      ${insert("a.task_id=NEW.id AND a.project_directory=NEW.project_directory")};
    END;
    CREATE TRIGGER IF NOT EXISTS trajectory_attempt_agent_task_delete AFTER DELETE ON tasks BEGIN
      DELETE FROM ${ATTEMPT_AGENT_TABLE} WHERE task_id=OLD.id AND project_directory=OLD.project_directory;
    END;
  `)
}
