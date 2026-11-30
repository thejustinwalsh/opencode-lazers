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
    CREATE INDEX IF NOT EXISTS gambit_observation_candidate
      ON gambit_observation_facts(candidate_id,context,sequence);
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
      delivery_after INTEGER NOT NULL DEFAULT 0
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
  `)
  for (const table of [
    "gambit_observation_facts",
    "gambit_evaluations",
    "gambit_evaluation_sources",
    "gambit_review_inputs",
    "gambit_regressions",
  ]) {
    for (const operation of ["UPDATE", "DELETE"])
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_immutable_${operation}
        BEFORE ${operation} ON ${table} BEGIN
        SELECT RAISE(ABORT,'Gambit evaluation evidence is immutable'); END`)
  }
}
