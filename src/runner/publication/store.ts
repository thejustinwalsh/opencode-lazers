import { randomUUID } from "node:crypto"
import type { Database } from "bun:sqlite"
import { schemaModules } from "../../database-schema.ts"
import type { TaskRepository } from "../../storage.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { publicationTransition, type PublicationState } from "./machine.ts"
import { landingCancelledIn } from "../pr-delivery/landing-binding.ts"

export type PublicationInput = {
  projectDirectory: string
  taskID: string
  targetID: string
  reviewedCommit: string
  remote: string
  repository: string
  headBranch: string
  baseBranch: string
}

export type PublicationResult = {
  remoteHead?: string
  pullRequestID: string
  pullRequestNumber: number
  pullRequestURL: string
  pullRequestTitle: string
}

export type PublicationRow = PublicationInput & {
  id: string
  state: PublicationState
  attempts: number
  nextAttemptAt: number
  lastError: string | null
  leaseOwner: string | null
  leaseExpiresAt: number | null
  createdAt: number
  updatedAt: number
  publishedCommit: string | null
}

export type PublicationView = {
  targetID: string
  state: PublicationState
  reviewedCommit: string
  attempts: number
  reason: string | null
  nextAttemptAt: number | null
}

export class PublicationReconciliationRequired extends Error {
  readonly code = "publication_reconciliation_required"

  constructor(message: string) {
    super(message)
    this.name = "PublicationReconciliationRequired"
  }
}

const publicationDDL = `
  CREATE TABLE IF NOT EXISTS runner_publications (
    id TEXT PRIMARY KEY,
    project_directory TEXT NOT NULL,
    task_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    reviewed_commit TEXT NOT NULL,
    remote TEXT NOT NULL,
    repository TEXT NOT NULL,
    head_branch TEXT NOT NULL,
    base_branch TEXT NOT NULL,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    last_error TEXT,
    lease_owner TEXT,
    lease_expires_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    published_commit TEXT,
    UNIQUE(project_directory, target_id)
  );
  CREATE INDEX IF NOT EXISTS runner_publications_due
    ON runner_publications(project_directory, state, next_attempt_at);
  CREATE INDEX IF NOT EXISTS runner_publications_leases
    ON runner_publications(project_directory, lease_expires_at) WHERE state='publishing';
`

function installPublicationSchema(db: Database): void {
  db.exec(publicationDDL)
}

export function installPublication(repository: TaskRepository): void {
  const schema = schemaModules["runner-publication"]
  repository.installSchema(
    "runner-publication",
    schema.generation,
    schema.tables,
    installPublicationSchema,
  )
}

function selectColumns() {
  return `
    id,
    project_directory AS projectDirectory,
    task_id AS taskID,
    target_id AS targetID,
    reviewed_commit AS reviewedCommit,
    remote,
    repository,
    head_branch AS headBranch,
    base_branch AS baseBranch,
    state,
    attempts,
    next_attempt_at AS nextAttemptAt,
    last_error AS lastError,
    lease_owner AS leaseOwner,
    lease_expires_at AS leaseExpiresAt,
    created_at AS createdAt,
    updated_at AS updatedAt,
    published_commit AS publishedCommit
  `
}

function rowIn(db: Database, id: string): PublicationRow | undefined {
  return (
    db
      .query<PublicationRow, [string]>(
        `SELECT ${selectColumns()} FROM runner_publications WHERE id=? LIMIT 1`,
      )
      .get(id) ?? undefined
  )
}

export function readPublicationRowIn(
  db: Database,
  projectDirectory: string,
  targetID: string,
): PublicationRow | undefined {
  return (
    db
      .query<PublicationRow, [string, string]>(
        `SELECT ${selectColumns()} FROM runner_publications
       WHERE project_directory=? AND target_id=? LIMIT 1`,
      )
      .get(projectDirectory, targetID) ?? undefined
  )
}

function stateForClaim(row: PublicationRow, now: number): PublicationState {
  let state = row.state
  if (state === "publishing" && (row.leaseExpiresAt ?? 0) <= now)
    state = publicationTransition(state, { type: "LEASE_EXPIRED" })
  return publicationTransition(state, { type: "CLAIM" })
}

function assertImmutable(existing: PublicationRow, input: PublicationInput, db: Database): void {
  const keys: Array<keyof PublicationInput> = ["taskID", "remote", "repository", "headBranch"]
  for (const key of keys) {
    if (existing[key] !== input[key])
      throw new Error(`Publication target ${input.targetID} is already bound to a different ${key}`)
  }
  if (existing.baseBranch === input.baseBranch) return
  const target = db
    .query<{ base_branch: string }, [string, string]>(
      `SELECT base_branch FROM code_review_integration_targets
       WHERE project_directory=? AND target_id=? LIMIT 1`,
    )
    .get(input.projectDirectory, input.targetID)
  if (!target || target.base_branch !== input.baseBranch)
    throw new Error(
      `Publication target ${input.targetID} is already bound to a different baseBranch`,
    )
}

export function enqueuePublicationIn(
  db: Database,
  input: PublicationInput,
  now = Date.now(),
): PublicationRow {
  const existing = readPublicationRowIn(db, input.projectDirectory, input.targetID)
  if (existing) {
    assertImmutable(existing, input, db)
    if (existing.reviewedCommit !== input.reviewedCommit) {
      const state = publicationTransition(existing.state, { type: "REVIEW_ACCEPTED" })
      db.query(
        `UPDATE runner_publications
         SET reviewed_commit=?,base_branch=?,state=?,attempts=0,next_attempt_at=?,last_error=NULL,
             lease_owner=NULL,lease_expires_at=NULL,updated_at=?
         WHERE id=? AND project_directory=? AND target_id=?`,
      ).run(
        input.reviewedCommit,
        input.baseBranch,
        state,
        now,
        now,
        existing.id,
        input.projectDirectory,
        input.targetID,
      )
      return rowIn(db, existing.id)!
    }
    if (existing.baseBranch !== input.baseBranch) {
      db.query(
        `UPDATE runner_publications SET base_branch=?,updated_at=?
         WHERE id=? AND project_directory=? AND target_id=?`,
      ).run(input.baseBranch, now, existing.id, input.projectDirectory, input.targetID)
      return rowIn(db, existing.id)!
    }
    return existing
  }
  const id = randomUUID()
  db.query(
    `INSERT INTO runner_publications(
      id,project_directory,task_id,target_id,reviewed_commit,remote,repository,head_branch,base_branch,
      state,attempts,next_attempt_at,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,'queued',0,?,?,?)`,
  ).run(
    id,
    input.projectDirectory,
    input.taskID,
    input.targetID,
    input.reviewedCommit,
    input.remote,
    input.repository,
    input.headBranch,
    input.baseBranch,
    now,
    now,
    now,
  )
  return rowIn(db, id)!
}

export function readPublicationIn(
  db: Database,
  projectDirectory: string,
  targetID: string,
): PublicationView | undefined {
  return (
    db
      .query<PublicationView, [string, string]>(
        `SELECT target_id AS targetID, state, reviewed_commit AS reviewedCommit, attempts, last_error AS reason,
       CASE state WHEN 'queued' THEN next_attempt_at WHEN 'publishing' THEN lease_expires_at END AS nextAttemptAt
     FROM runner_publications WHERE project_directory=? AND target_id=? LIMIT 1`,
      )
      .get(projectDirectory, targetID) ?? undefined
  )
}

export class PublicationStore {
  private readonly targets: CodeReviewIntegrationTargetStore

  constructor(private readonly repository: TaskRepository) {
    this.targets = new CodeReviewIntegrationTargetStore(repository)
  }

  enqueue(input: PublicationInput, now = Date.now()): PublicationRow {
    const previous = this.repository.read((db) =>
      readPublicationRowIn(db, input.projectDirectory, input.targetID),
    )
    const row = this.repository.atomic((db) => enqueuePublicationIn(db, input, now))
    if (
      !previous ||
      previous.reviewedCommit !== row.reviewedCommit ||
      previous.baseBranch !== row.baseBranch ||
      previous.state !== row.state
    )
      this.repository.changed()
    return row
  }

  read(projectDirectory: string, targetID: string): PublicationView | undefined {
    return this.repository.read((db) => readPublicationIn(db, projectDirectory, targetID))
  }

  nextWakeAt(): number | undefined {
    return this.repository.read((db) => {
      const value = db
        .query<{ nextWakeAt: number | null }, [string]>(
          `SELECT min(due) AS nextWakeAt FROM (
             SELECT min(next_attempt_at) AS due FROM runner_publications WHERE project_directory=?1 AND state='queued'
             UNION ALL
             SELECT min(lease_expires_at) AS due FROM runner_publications WHERE project_directory=?1 AND state='publishing'
           )`,
        )
        .get(this.repository.projectDirectory)?.nextWakeAt
      return value ?? undefined
    })
  }

  claimDue(owner: string, now: number, leaseMs: number, limit: number): PublicationRow[] {
    return this.repository.atomic((db) => {
      const candidates = db
        .query<PublicationRow, [string, number, number, number]>(
          `SELECT ${selectColumns()} FROM runner_publications
           WHERE project_directory=? AND next_attempt_at<=?
             AND (state='queued' OR (state='publishing' AND lease_expires_at<=?))
           ORDER BY next_attempt_at, created_at LIMIT ?`,
        )
        .all(this.repository.projectDirectory, now, now, limit)

      const claimed: PublicationRow[] = []
      for (const candidate of candidates) {
        const nextState = stateForClaim(candidate, now)
        const claimOwner = `${owner}:${randomUUID()}`
        const result = db
          .query(
            `UPDATE runner_publications
             SET state=?, lease_owner=?, lease_expires_at=?, updated_at=?,
                 base_branch=coalesce((SELECT t.base_branch FROM code_review_integration_targets t
                    WHERE t.project_directory=runner_publications.project_directory AND t.target_id=runner_publications.target_id
                      AND t.repository=runner_publications.repository AND t.observed_head=runner_publications.reviewed_commit),
                    base_branch)
             WHERE id=? AND project_directory=?
               AND (state='queued' OR (state='publishing' AND lease_expires_at<=?))`,
          )
          .run(
            nextState,
            claimOwner,
            now + leaseMs,
            now,
            candidate.id,
            this.repository.projectDirectory,
            now,
          )
        if (result.changes > 0) claimed.push(rowIn(db, candidate.id)!)
      }
      if (claimed.length > 0) this.repository.changed()
      return claimed
    })
  }

  retireCancelled(owner: string, id: string): boolean {
    return this.repository.atomic((db) => {
      const row = rowIn(db, id)
      if (!row || row.state !== "publishing" || row.leaseOwner !== owner) return false
      if (!landingCancelledIn(db, row.projectDirectory, row.targetID, row.taskID)) return false
      // Only retire the scheduled effect. The review, target and artifacts still describe the work.
      db.query("DELETE FROM runner_publications WHERE id=?").run(id)
      this.repository.changed()
      return true
    })
  }

  renewForPublish(
    owner: string,
    id: string,
    reviewedCommit: string,
    now: number,
    leaseMs: number,
  ): PublicationRow | undefined {
    return this.repository.atomic((db) => {
      const renewed = db
        .query(
          `UPDATE runner_publications
           SET lease_expires_at=?,updated_at=?
           WHERE id=? AND project_directory=? AND state='publishing' AND lease_owner=?
             AND reviewed_commit=? AND lease_expires_at>?`,
        )
        .run(now + leaseMs, now, id, this.repository.projectDirectory, owner, reviewedCommit, now)
      if (renewed.changes !== 1) return undefined
      return rowIn(db, id)
    })
  }

  markPublished(owner: string, id: string, result: PublicationResult, now = Date.now()): boolean {
    return this.repository.atomic((db) => {
      const row = rowIn(db, id)
      if (!row || row.state !== "publishing" || row.leaseOwner !== owner) return false
      const state = publicationTransition(row.state, { type: "PUBLISHED" })
      this.targets.bindPullRequestIn(
        db,
        row.targetID,
        {
          id: result.pullRequestID,
          number: result.pullRequestNumber,
          url: result.pullRequestURL,
          title: result.pullRequestTitle,
        },
        now,
      )
      const updated = db
        .query(
          `UPDATE runner_publications SET state=?,published_commit=?,lease_owner=NULL,lease_expires_at=NULL,last_error=NULL,updated_at=?
           WHERE id=? AND state='publishing' AND lease_owner=?`,
        )
        .run(state, result.remoteHead ?? row.reviewedCommit, now, id, owner)
      if (updated.changes > 0) this.repository.changed()
      return updated.changes > 0
    })
  }

  markRetry(owner: string, id: string, error: unknown, now = Date.now(), waitMs?: number): boolean {
    return this.repository.atomic((db) => {
      const row = rowIn(db, id)
      if (!row || row.state !== "publishing" || row.leaseOwner !== owner) return false
      const state = publicationTransition(row.state, { type: "RETRY" })
      const attempts = row.attempts + 1
      const delay = waitMs ?? Math.min(300_000, 1_000 * 2 ** Math.min(attempts - 1, 8))
      const reason = String(error instanceof Error ? error.message : error)
      const updated = db
        .query(
          `UPDATE runner_publications SET state=?,attempts=?,next_attempt_at=?,last_error=?,
             lease_owner=NULL,lease_expires_at=NULL,updated_at=?
           WHERE id=? AND state='publishing' AND lease_owner=?`,
        )
        .run(state, attempts, now + delay, reason, now, id, owner)
      if (updated.changes > 0) this.repository.changed()
      return updated.changes > 0
    })
  }
}
