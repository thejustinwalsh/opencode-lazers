import type { Database } from "bun:sqlite"
import type { ProjectSetupProofCounts, ProjectSetupSummary } from "../contract.ts"
import { parseProfile } from "../profile.ts"

type ActiveRevision = {
  id: number
  revision: number
  payload: string
}

type ProofAggregate = {
  total: number
  proven: number
  failed: number
  notRun: number
  asOf: number | null
}

const NO_PROOFS: ProjectSetupProofCounts = {
  total: 0,
  proven: 0,
  failed: 0,
  notRun: 0,
}

function isReadableProfile(payload: string): boolean {
  try {
    return parseProfile(JSON.parse(payload)).ok
  } catch {
    return false
  }
}

function proofAggregate(db: Database, revisionID: number): ProofAggregate {
  const row = db
    .query<ProofAggregate, [number]>(
      `SELECT COUNT(*) AS total,
         COALESCE(SUM(outcome='proven'),0) AS proven,
         COALESCE(SUM(outcome='failed'),0) AS failed,
         COALESCE(SUM(outcome='not-run'),0) AS notRun,
         MAX(ran_at) AS asOf
       FROM lazers_profile_proofs WHERE revision_id=?`,
    )
    .get(revisionID)!
  return row
}

/**
 * Compact setup state for a registered project. It reads one active revision and aggregates its
 * proof rows; profile documents and proof output tails stay on the selected-project detail streams.
 */
export function projectSetupSummaryIn(
  db: Database,
  project: Pick<ProjectSetupSummary, "key" | "code" | "name" | "checkouts">,
): ProjectSetupSummary {
  const revision = db
    .query<ActiveRevision, [string]>(
      `SELECT id,revision,payload FROM lazers_profile_revisions
       WHERE project_key=? AND state='active' ORDER BY revision DESC LIMIT 1`,
    )
    .get(project.key)

  if (!revision)
    return {
      key: project.key,
      code: project.code,
      name: project.name,
      checkouts: project.checkouts,
      state: "no-profile",
      revision: null,
      proofDate: null,
      proofCounts: { ...NO_PROOFS },
    }

  const proofs = proofAggregate(db, revision.id)
  return {
    key: project.key,
    code: project.code,
    name: project.name,
    checkouts: project.checkouts,
    state: isReadableProfile(revision.payload) ? "active" : "invalid-unreadable",
    revision: revision.revision,
    proofDate: proofs.asOf,
    proofCounts: {
      total: proofs.total,
      proven: proofs.proven,
      failed: proofs.failed,
      notRun: proofs.notRun,
    },
  }
}

/** The saved verification commands shown inline. Setup logs and effective command expansions stay
 * in the existing profile detail UI. A saved check without a proof row is still visible. */
export function savedSetupChecksIn(db: Database, projectKey: string, revision: number) {
  const active = db
    .query<ActiveRevision, [string, number]>(
      `SELECT id,revision,payload FROM lazers_profile_revisions
       WHERE project_key=? AND revision=? AND state='active' LIMIT 1`,
    )
    .get(projectKey, revision)
  if (!active) return []
  const parsed = parseProfile(JSON.parse(active.payload))
  if (!parsed.ok) return []
  const rows = db
    .query<
      {
        command_key: string
        outcome: "proven" | "failed" | "not-run"
        duration_ms: number
        timed_out: number
      },
      [number, string, number]
    >(
      `SELECT command_key,outcome,duration_ms,timed_out FROM lazers_profile_proofs
       WHERE revision_id=? AND command_key IN (SELECT value FROM json_each(?)) LIMIT ?`,
    )
    .all(
      active.id,
      JSON.stringify(parsed.profile.verify.map(({ id }) => `verify:${id}`)),
      parsed.profile.verify.length,
    )
  const proofs = new Map(rows.map((row) => [row.command_key, row]))
  return parsed.profile.verify.map(({ id, command }) => {
    const proof = proofs.get(`verify:${id}`)
    return {
      id,
      command,
      outcome: proof?.outcome ?? "not-run",
      durationMs: proof?.duration_ms ?? null,
      timedOut: proof?.timed_out === 1,
    }
  })
}
