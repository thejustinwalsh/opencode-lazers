import type { Database } from "bun:sqlite"

export function installEvaluationSchema(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gambit_observation_facts (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      candidate_id TEXT NOT NULL REFERENCES gambit_candidates(id),
      unit_id TEXT NOT NULL,
      context TEXT NOT NULL,
      source TEXT NOT NULL,
      fact_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gambit_observation_current (
      candidate_id TEXT NOT NULL REFERENCES gambit_candidates(id),
      unit_id TEXT NOT NULL,
      sequence INTEGER NOT NULL REFERENCES gambit_observation_facts(sequence),
      PRIMARY KEY(candidate_id,unit_id)
    );
    CREATE TABLE IF NOT EXISTS gambit_observation_review_current (
      candidate_id TEXT NOT NULL, unit_id TEXT NOT NULL, source_key TEXT NOT NULL,
      sequence INTEGER NOT NULL REFERENCES gambit_observation_facts(sequence),
      PRIMARY KEY(candidate_id,unit_id)
    );
    INSERT INTO gambit_observation_review_current(candidate_id,unit_id,source_key,sequence)
      SELECT f.candidate_id,f.unit_id,COALESCE(json_extract(f.fact_json,'$.reviewSource'),f.source),f.sequence
      FROM gambit_observation_current c JOIN gambit_observation_facts f ON f.sequence=c.sequence
      WHERE true ON CONFLICT(candidate_id,unit_id) DO NOTHING;
    CREATE INDEX IF NOT EXISTS gambit_observation_candidate
      ON gambit_observation_facts(candidate_id,context,sequence);
    CREATE INDEX IF NOT EXISTS gambit_observation_unit
      ON gambit_observation_facts(candidate_id,unit_id,sequence);
    CREATE TABLE IF NOT EXISTS gambit_evaluations (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      candidate_id TEXT NOT NULL REFERENCES gambit_candidates(id),
      context TEXT NOT NULL,
      watermark TEXT NOT NULL,
      version TEXT NOT NULL,
      summary_json TEXT NOT NULL,
      from_state TEXT NOT NULL,
      to_state TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(candidate_id,context,watermark,version)
    );
    CREATE INDEX IF NOT EXISTS gambit_evaluations_candidate
      ON gambit_evaluations(candidate_id,sequence);
    CREATE TABLE IF NOT EXISTS gambit_evaluation_sources (
      evaluation_sequence INTEGER NOT NULL REFERENCES gambit_evaluations(sequence),
      observation_sequence INTEGER NOT NULL REFERENCES gambit_observation_facts(sequence),
      PRIMARY KEY(evaluation_sequence,observation_sequence)
    );
    CREATE TABLE IF NOT EXISTS gambit_evaluation_cursor (
      project_key TEXT PRIMARY KEY,
      delivery_after INTEGER NOT NULL DEFAULT 0,
      builder_after INTEGER NOT NULL DEFAULT 0,
      builder_revision INTEGER NOT NULL DEFAULT 0,
      builder_started INTEGER NOT NULL DEFAULT -1,
      builder_completed INTEGER NOT NULL DEFAULT -1,
      builder_prices TEXT
    );
    CREATE TABLE IF NOT EXISTS gambit_review_inputs (
      run_id TEXT PRIMARY KEY REFERENCES gambit_builder_runs(id),
      input_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gambit_regressions (
      candidate_id TEXT NOT NULL REFERENCES gambit_candidates(id),
      evidence_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(candidate_id,evidence_id)
    );
    CREATE TABLE IF NOT EXISTS gambit_economic_sources (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      source_key TEXT NOT NULL UNIQUE,
      project_key TEXT NOT NULL,
      operation_key TEXT NOT NULL,
      task_id TEXT,
      category TEXT NOT NULL CHECK(category IN ('work','initialization','review')),
      money REAL,
      effort REAL,
      source_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gambit_economic_current (
      project_key TEXT NOT NULL, operation_key TEXT NOT NULL,
      sequence INTEGER NOT NULL REFERENCES gambit_economic_sources(sequence),
      PRIMARY KEY(project_key,operation_key)
    );
    CREATE INDEX IF NOT EXISTS gambit_economic_sources_task
      ON gambit_economic_sources(project_key,task_id,category,sequence);
    CREATE INDEX IF NOT EXISTS gambit_economic_current_source
      ON gambit_economic_current(sequence);
    CREATE INDEX IF NOT EXISTS gambit_economic_scope_sequence
      ON gambit_economic_sources(project_key,task_id,sequence);
    CREATE INDEX IF NOT EXISTS gambit_economic_operation_sequence
      ON gambit_economic_sources(project_key,operation_key,sequence);
    CREATE TABLE IF NOT EXISTS gambit_observation_accounting (
      observation_sequence INTEGER NOT NULL REFERENCES gambit_observation_facts(sequence),
      source_sequence INTEGER NOT NULL REFERENCES gambit_economic_sources(sequence),
      PRIMARY KEY(observation_sequence,source_sequence)
    );
    CREATE INDEX IF NOT EXISTS gambit_observation_accounting_source
      ON gambit_observation_accounting(source_sequence,observation_sequence);
  `)
  for (const [name, type] of [
    ["builder_after", "INTEGER NOT NULL DEFAULT 0"],
    ["builder_revision", "INTEGER NOT NULL DEFAULT 0"],
    ["builder_started", "INTEGER NOT NULL DEFAULT -1"],
    ["builder_completed", "INTEGER NOT NULL DEFAULT -1"],
    ["builder_prices", "TEXT"],
  ] as const) {
    const present = db
      .query(`SELECT 1 FROM pragma_table_info('gambit_evaluation_cursor') WHERE name=?`)
      .get(name)
    if (!present) db.exec(`ALTER TABLE gambit_evaluation_cursor ADD COLUMN ${name} ${type}`)
  }
  for (const table of [
    "gambit_observation_facts",
    "gambit_evaluations",
    "gambit_evaluation_sources",
    "gambit_review_inputs",
    "gambit_regressions",
    "gambit_economic_sources",
    "gambit_observation_accounting",
  ]) {
    for (const operation of ["UPDATE", "DELETE"])
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_immutable_${operation}
        BEFORE ${operation} ON ${table} BEGIN
        SELECT RAISE(ABORT,'Gambit evaluation evidence is immutable'); END`)
  }
}
