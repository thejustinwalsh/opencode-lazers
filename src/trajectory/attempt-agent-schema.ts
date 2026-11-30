import type { Database } from "bun:sqlite"

export const ATTEMPT_AGENT_TABLE = "trajectory_attempt_agent"
export const ATTEMPT_AGENT_PROJECTION = "trajectory-attempt-agent"

// JSON.parse uses the last duplicate member. NULL type here means absent, not JSON null.
const lastMember = (json: string, key: string) => `
  SELECT type,value,id FROM json_each(${json}) WHERE key='${key}'
  UNION ALL SELECT NULL,NULL,-1 ORDER BY id DESC LIMIT 1`

// WorkerAgent and SQLite both count code points, but SQLite length stops at NUL.
// For those strings count UTF-8 leaders (at most four bytes per code point).
const validAgentLength = `CASE
    WHEN instr(field.value,char(0)) = 0 THEN length(field.value) BETWEEN 1 AND 200
    WHEN length(CAST(field.value AS BLOB)) <= 200 THEN 1
    WHEN length(CAST(field.value AS BLOB)) > 800 THEN 0
    ELSE (
      WITH RECURSIVE bytes(hex, pos, units) AS (
        SELECT hex(field.value),1,0
        UNION ALL
        SELECT hex,pos+2,units+(substr(hex,pos,1) NOT GLOB '[89AB]')
        FROM bytes WHERE pos <= length(hex) AND units <= 200
      )
      SELECT max(units) <= 200 FROM bytes
    ) END`

// Matches attemptWorkerAgent: only an absent agent on a valid default owning plan can fall back.
const identity = `CASE WHEN json_valid(a.policy) THEN CASE
  WHEN json_type(a.policy) = 'object' THEN (
    SELECT CASE
      WHEN field.type = 'text' AND (${validAgentLength}) THEN field.value
      WHEN field.type IS NULL AND json_valid(p.body) THEN CASE
        WHEN json_type(p.body) = 'object' AND (
          SELECT type IS NULL OR (type = 'text' AND value = 'lazers-implementor')
          FROM (${lastMember("p.body", "workerAgent")})
        ) THEN 'lazers-implementor' END
    END FROM (${lastMember("a.policy", "agent")}) AS field
  )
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
