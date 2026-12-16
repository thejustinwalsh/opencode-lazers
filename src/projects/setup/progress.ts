import type { Database } from "bun:sqlite"
import type { TaskRepository } from "../../storage.ts"
import { parseProfile, type ProjectProfile } from "../profile.ts"

/** A deliberately small, safe description of a profile for setup surfaces. */
export type SetupProfileProjection = {
  toolchains: string[]
  audit: ProjectProfile["audit"]
  verify: string[]
}

/**
 * The proof runner's observable progress. It is a read projection, not a lifecycle state or a
 * second source of truth. Commands, output, session identity and profile secrets never enter it.
 */
export type SetupProofProgress = {
  phase: string
  startedAt: number
  lastOutputAt: number | null
  fresh: boolean
  staged: SetupProfileProjection
}

/** The project-scoped setup read used by Settings and the optional MCP card. */
export type ProjectSetupProgress = {
  active: SetupProfileProjection | null
  running: SetupProofProgress | null
}

/** A quiet proof is called stale for the UI after this window; no workflow state is changed. */
export const SETUP_PROGRESS_FRESHNESS_MS = 2 * 60 * 1000
const SETUP_PROGRESS_RETENTION_MS = 24 * 60 * 60 * 1000

type SetupProgressRow = {
  id: string
  phase: string
  started_at: number
  last_output_at: number | null
  staged_toolchains: string
  staged_audit: string
  staged_verify_ids: string
}

const projectionOf = (profile: ProjectProfile): SetupProfileProjection => ({
  toolchains: [...profile.toolchains],
  audit: profile.audit,
  verify: profile.verify.map((entry) => entry.id),
})

function projectionFromRow(row: SetupProgressRow): SetupProfileProjection | undefined {
  try {
    const toolchains = JSON.parse(row.staged_toolchains)
    const verify = JSON.parse(row.staged_verify_ids)
    if (
      !Array.isArray(toolchains) ||
      !toolchains.every((value): value is string => typeof value === "string") ||
      !Array.isArray(verify) ||
      !verify.every((value): value is string => typeof value === "string") ||
      (row.staged_audit !== "fallow" && row.staged_audit !== "off")
    )
      return undefined
    return { toolchains, audit: row.staged_audit, verify }
  } catch {
    return undefined
  }
}

function activeProjectionIn(db: Database, projectKey: string): SetupProfileProjection | null {
  const row = db
    .query<{ payload: string }, [string]>(
      `SELECT payload FROM lazers_profile_revisions
       WHERE project_key=? AND state='active' ORDER BY revision DESC LIMIT 1`,
    )
    .get(projectKey)
  if (!row) return null
  try {
    const parsed = parseProfile(JSON.parse(row.payload))
    return parsed.ok ? projectionOf(parsed.profile) : null
  } catch {
    return null
  }
}

/** Installs the transient snapshot table alongside the project-profile tables. */
export function installSetupProgressSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lazers_profile_setup_progress (
      id TEXT PRIMARY KEY,
      project_key TEXT NOT NULL,
      phase TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      last_output_at INTEGER,
      staged_toolchains TEXT NOT NULL,
      staged_audit TEXT NOT NULL CHECK(staged_audit IN ('fallow','off')),
      staged_verify_ids TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS lazers_profile_setup_progress_project
      ON lazers_profile_setup_progress(project_key, started_at DESC);
  `)
}

/**
 * Reads one project's setup progress. The newest run is selected and is marked `fresh: false`
 * after the bounded quiet window, which lets a surface explain a likely stall without inventing a
 * workflow state or pretending that an in-memory worker is still alive.
 */
export function projectSetupProgressIn(
  db: Database,
  projectKey: string,
  now = Date.now(),
): ProjectSetupProgress {
  const row = db
    .query<SetupProgressRow, [string, number]>(
      `SELECT id,phase,started_at,last_output_at,staged_toolchains,staged_audit,staged_verify_ids
       FROM lazers_profile_setup_progress
       WHERE project_key=? AND started_at>=?
       ORDER BY started_at DESC LIMIT 1`,
    )
    .get(projectKey, now - SETUP_PROGRESS_RETENTION_MS)
  const staged = row ? projectionFromRow(row) : undefined
  const running =
    row && staged
      ? {
          phase: row.phase,
          startedAt: row.started_at,
          lastOutputAt: row.last_output_at,
          fresh:
            now - Math.max(row.last_output_at ?? row.started_at, row.started_at) <=
            SETUP_PROGRESS_FRESHNESS_MS,
          staged,
        }
      : null
  return { active: activeProjectionIn(db, projectKey), running }
}

/** Begin one project-scoped snapshot and return its bounded update/cleanup handle. */
export function beginSetupProgress(
  repository: Pick<TaskRepository, "atomic">,
  projectKey: string,
  profile: ProjectProfile,
  now = Date.now(),
): {
  updatePhase(phase: string, at?: number): void
  recordOutput(at?: number): void
  finish(): void
} {
  const id = crypto.randomUUID()
  const staged = projectionOf(profile)
  repository.atomic((db) => {
    // A project has one visible setup run. A retry supersedes the previous advisory
    // snapshot while the old worker is still allowed to finish and clean up its own row.
    // Keeping both rows makes a late phase update from the old run appear current.
    db.query("DELETE FROM lazers_profile_setup_progress WHERE project_key=?").run(projectKey)
    db.query(
      `INSERT INTO lazers_profile_setup_progress
       (id,project_key,phase,started_at,last_output_at,staged_toolchains,staged_audit,staged_verify_ids)
       VALUES(?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      projectKey,
      "Preparing profile proof",
      now,
      null,
      JSON.stringify(staged.toolchains),
      staged.audit,
      JSON.stringify(staged.verify),
    )
  })
  let finished = false
  let lastWrite = 0
  const updatePhase = (phase: string, at = Date.now()) => {
    if (finished) return
    lastWrite = 0
    repository.atomic((db) =>
      db
        .query(
          "UPDATE lazers_profile_setup_progress SET phase=?,started_at=?,last_output_at=NULL WHERE id=?",
        )
        .run(phase, at, id),
    )
  }
  const recordOutput = (at = Date.now()) => {
    if (finished || (lastWrite && at - lastWrite < 1_000)) return
    lastWrite = at
    repository.atomic((db) =>
      db.query("UPDATE lazers_profile_setup_progress SET last_output_at=? WHERE id=?").run(at, id),
    )
  }
  const finish = () => {
    if (finished) return
    finished = true
    repository.atomic((db) =>
      db.query("DELETE FROM lazers_profile_setup_progress WHERE id=?").run(id),
    )
  }
  return { updatePhase, recordOutput, finish }
}
