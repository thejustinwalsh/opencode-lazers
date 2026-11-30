import type { Database } from "bun:sqlite"
import { WorkerPersona } from "../runner/schema.ts"

const CREATE = `
  CREATE TABLE IF NOT EXISTS model_mappings (
    scope TEXT NOT NULL CHECK(scope IN ('shared','project','task')),
    project_directory TEXT NOT NULL,
    task_id TEXT NOT NULL,
    persona TEXT NOT NULL,
    subject_kind TEXT NOT NULL CHECK(subject_kind IN ('persona','native-agent')),
    revision INTEGER NOT NULL CHECK(revision > 0),
    payload TEXT NOT NULL,
    PRIMARY KEY(scope,project_directory,task_id,persona,subject_kind,revision)
  );`

/** Run inside the assignment module's install transaction, before rebuilding its projection. */
export function installModelMappingTable(db: Database) {
  const old = db
    .query("SELECT 1 FROM pragma_table_info('model_mappings') WHERE name='persona'")
    .get()
  if (
    old &&
    !db.query("SELECT 1 FROM pragma_table_info('model_mappings') WHERE name='subject_kind'").get()
  ) {
    db.exec("ALTER TABLE model_mappings RENAME TO model_mappings_legacy")
    db.exec(CREATE)
    db.query(
      `INSERT INTO model_mappings(scope,project_directory,task_id,persona,subject_kind,revision,payload)
       SELECT scope,project_directory,task_id,persona,
         CASE WHEN persona IN (${WorkerPersona.options.map(() => "?").join(",")})
           THEN 'persona' ELSE 'native-agent' END,
         revision,payload FROM model_mappings_legacy`,
    ).run(...WorkerPersona.options)
    db.exec("DROP TABLE model_mappings_legacy")
  } else db.exec(CREATE)
}
