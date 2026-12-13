import type { Database } from "bun:sqlite"
import type { TaskRepository } from "../../storage.ts"
import { readReviewWatchIn } from "./review-watch.ts"

export type AutoMergeSubmission = {
  actionID: string
  taskID: string
  targetID: string
  repository: string
  pullRequestNumber: number
  head: string
}

/** Exact GitHub readback used to reconcile a persisted submission across restart. */
export type AutoMergeReadback = {
  repository: string
  pullRequestNumber: number
  head: string
  state: "OPEN" | "CLOSED" | "MERGED"
  mergedAt: string | null
  mergeCommit: string | null
  autoMergeEnabled?: boolean | null
  autoMergeEnabledAt?: string | null
}

export function installAutoMergeAttentionSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runner_pr_auto_merge_submissions (
      project_directory TEXT NOT NULL,
      target_id TEXT NOT NULL,
      action_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      repository TEXT NOT NULL,
      pull_request_number INTEGER NOT NULL,
      head TEXT NOT NULL,
      submitted_at INTEGER NOT NULL,
      submission_state TEXT NOT NULL,
      enabled_at TEXT,
      confirmed_at INTEGER,
      merged_at TEXT,
      merge_commit TEXT,
      attention_json TEXT,
      PRIMARY KEY(project_directory,target_id,head)
    );
    CREATE TABLE IF NOT EXISTS runner_pr_auto_merge_completions (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      project_directory TEXT NOT NULL,
      action_id TEXT NOT NULL,
      action_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(project_directory,action_id)
    );
    CREATE INDEX IF NOT EXISTS runner_pr_auto_merge_completion_page
      ON runner_pr_auto_merge_completions(project_directory,sequence);
  `)
}

function targetMatchesSubmissionIn(
  db: Database,
  projectDirectory: string,
  submission: AutoMergeSubmission,
): boolean {
  const targetMatches = db
    .query<{ taskMatches: number }, [string, string, string, string, string, string, number]>(
      `SELECT (
         landing_task_id=? OR EXISTS (
           SELECT 1 FROM code_review_integration_target_tasks task
           WHERE task.project_directory=target.project_directory
             AND task.target_id=target.target_id AND task.task_id=?
         )
       ) AS taskMatches
       FROM code_review_integration_targets target
       WHERE target.project_directory=? AND target.target_id=? AND target.repository=?
         AND target.observed_head=? AND json_extract(target.pull_request_json,'$.number')=?`,
    )
    .get(
      submission.taskID,
      submission.taskID,
      projectDirectory,
      submission.targetID,
      submission.repository,
      submission.head,
      submission.pullRequestNumber,
    )
  const watch = readReviewWatchIn(db, projectDirectory, submission.targetID)
  return Boolean(
    targetMatches?.taskMatches &&
    watch?.state === "mergeReady" &&
    watch.head === submission.head &&
    watch.actionID === submission.actionID,
  )
}

function recordAutoMergeAttemptIn(
  db: Database,
  projectDirectory: string,
  submission: AutoMergeSubmission,
  now: number,
): boolean {
  if (!targetMatchesSubmissionIn(db, projectDirectory, submission)) return false
  const prior = db
    .query<
      { state: string; actionID: string; confirmedAt: number | null },
      [string, string, string]
    >(
      `SELECT submission_state AS state,action_id AS actionID,confirmed_at AS confirmedAt
       FROM runner_pr_auto_merge_submissions
       WHERE project_directory=? AND target_id=? AND head=?`,
    )
    .get(projectDirectory, submission.targetID, submission.head)
  if (prior && prior.confirmedAt !== null) return false
  if (prior?.state === "submitted") return false
  if (prior?.state === "attempted" && prior.actionID !== submission.actionID) return false
  const inserted = db
    .query(
      `INSERT INTO runner_pr_auto_merge_submissions(
         project_directory,target_id,action_id,task_id,repository,
         pull_request_number,head,submitted_at,submission_state
       ) VALUES(?,?,?,?,?,?,?,?, 'attempted')
       ON CONFLICT(project_directory,target_id,head) DO UPDATE SET
         action_id=excluded.action_id,task_id=excluded.task_id,repository=excluded.repository,
         pull_request_number=excluded.pull_request_number,submitted_at=excluded.submitted_at,
         submission_state='attempted',enabled_at=NULL
       WHERE runner_pr_auto_merge_submissions.submission_state IN ('attempted','cancelled')`,
    )
    .run(
      projectDirectory,
      submission.targetID,
      submission.actionID,
      submission.taskID,
      submission.repository,
      submission.pullRequestNumber,
      submission.head,
      now,
    )
  return inserted.changes === 1
}

export function recordAutoMergeAttempt(
  repository: TaskRepository,
  submission: AutoMergeSubmission,
  now = Date.now(),
): boolean {
  return repository.atomic((db) =>
    recordAutoMergeAttemptIn(db, repository.projectDirectory, submission, now),
  )
}

// Either the CLI acknowledgement or PR Delivery's verified read can arrive first.
// A live CLI acknowledgement also reopens a record cancelled by a concurrent
// readback: the ack is direct evidence of this action's submission, while the
// cancelling read may predate the submission taking effect.
function acceptAutoMergeSubmissionIn(
  db: Database,
  projectDirectory: string,
  submission: AutoMergeSubmission,
  enabledAt: string | null = null,
): boolean {
  const accepted =
    db
      .query(
        `UPDATE runner_pr_auto_merge_submissions
         SET submission_state='submitted',enabled_at=coalesce(?,enabled_at)
         WHERE project_directory=? AND target_id=? AND repository=?
           AND pull_request_number=? AND head=?
           AND action_id=? AND submission_state IN ('attempted','submitted','cancelled')
           AND confirmed_at IS NULL`,
      )
      .run(
        enabledAt,
        projectDirectory,
        submission.targetID,
        submission.repository,
        submission.pullRequestNumber,
        submission.head,
        submission.actionID,
      ).changes > 0 ||
    Boolean(
      db
        .query(
          `SELECT 1 FROM runner_pr_auto_merge_submissions
         WHERE project_directory=? AND target_id=? AND repository=?
           AND pull_request_number=? AND head=? AND action_id=?
           AND submission_state='submitted'`,
        )
        .get(
          projectDirectory,
          submission.targetID,
          submission.repository,
          submission.pullRequestNumber,
          submission.head,
          submission.actionID,
        ),
    )
  if (accepted) confirmPersistedAutoMergeIn(db, projectDirectory, submission.targetID)
  return accepted
}

export function acceptAutoMergeSubmission(
  repository: TaskRepository,
  submission: AutoMergeSubmission,
  enabledAt: string | null = null,
): boolean {
  return repository.atomic((db) =>
    acceptAutoMergeSubmissionIn(db, repository.projectDirectory, submission, enabledAt),
  )
}

/**
 * Recovers a persisted submission whose acknowledgement was lost. Only an exact
 * GitHub readback of the submitted head accepts it: a merge landed at or after
 * the submission, or deferred auto-merge enabled at or after it.
 */
export function acceptAutoMergeFromReadback(
  repository: TaskRepository,
  submission: AutoMergeSubmission,
  readback: AutoMergeReadback,
): boolean {
  if (
    readback.repository !== submission.repository ||
    readback.pullRequestNumber !== submission.pullRequestNumber ||
    readback.head !== submission.head
  )
    return false
  return repository.atomic((db) => {
    const row = db
      .query<{ state: string; submittedAt: number; actionID: string }, [string, string, string]>(
        `SELECT submission_state AS state,submitted_at AS submittedAt,action_id AS actionID
         FROM runner_pr_auto_merge_submissions
         WHERE project_directory=? AND target_id=? AND head=?`,
      )
      .get(repository.projectDirectory, submission.targetID, submission.head)
    if (!row || row.state !== "attempted" || row.actionID !== submission.actionID) return false
    const observedAt =
      readback.state === "MERGED"
        ? Date.parse(readback.mergedAt ?? "")
        : readback.state === "OPEN" && readback.autoMergeEnabled === true
          ? Date.parse(readback.autoMergeEnabledAt ?? "")
          : Number.NaN
    if (!Number.isFinite(observedAt) || observedAt < row.submittedAt) return false
    return acceptAutoMergeSubmissionIn(
      db,
      repository.projectDirectory,
      submission,
      readback.state === "OPEN" ? (readback.autoMergeEnabledAt ?? null) : null,
    )
  })
}

export function ownsAutoMergeSubmission(
  repository: TaskRepository,
  submission: AutoMergeSubmission,
): boolean {
  return repository.read(
    (db) =>
      db
        .query(
          `SELECT 1 FROM runner_pr_auto_merge_submissions
         WHERE project_directory=? AND target_id=? AND repository=?
           AND pull_request_number=? AND head=? AND submission_state='submitted'`,
        )
        .get(
          repository.projectDirectory,
          submission.targetID,
          submission.repository,
          submission.pullRequestNumber,
          submission.head,
        ) !== null,
  )
}

export function cancelAutoMergeSubmissionIn(
  db: Database,
  projectDirectory: string,
  targetID: string,
  head: string,
): void {
  db.query(
    `UPDATE runner_pr_auto_merge_submissions SET submission_state='cancelled'
     WHERE project_directory=? AND target_id=? AND head=?
       AND submission_state IN ('attempted','submitted')
       AND confirmed_at IS NULL`,
  ).run(projectDirectory, targetID, head)
}

export function confirmPersistedAutoMergeIn(
  db: Database,
  projectDirectory: string,
  targetID: string,
  now = Date.now(),
): void {
  const readback = db
    .query<MergedDeliveryReadback, [string, string]>(
      `SELECT delivery.project_directory AS projectDirectory,delivery.target_id AS targetID,
            delivery.repository,delivery.pull_request_number AS pullRequestNumber,
            delivery.current_head AS head,delivery.current_merged_at AS mergedAt,
            delivery.current_merge_commit AS mergeCommit
     FROM runner_pr_deliveries delivery
     JOIN runner_pr_auto_merge_submissions submission
       ON submission.project_directory=delivery.project_directory AND submission.target_id=delivery.target_id
      AND submission.repository=delivery.repository AND submission.pull_request_number=delivery.pull_request_number
      AND submission.head=delivery.current_head
     WHERE delivery.project_directory=? AND delivery.target_id=? AND delivery.state='merged'
       AND submission.submission_state IN ('submitted','attempted') AND submission.confirmed_at IS NULL`,
    )
    .get(projectDirectory, targetID)
  if (readback) confirmAutoMergeIn(db, readback, now)
}

type MergedDeliveryReadback = {
  projectDirectory: string
  targetID: string
  repository: string
  pullRequestNumber: number
  head: string
  mergedAt: string | null
  mergeCommit: string | null
}

function confirmAutoMergeIn(db: Database, readback: MergedDeliveryReadback, now: number): boolean {
  if (!readback.mergedAt || !readback.mergeCommit) return false
  const submission = db
    .query<
      {
        taskID: string
        actionID: string
        submittedAt: number
        state: string
        pullRequestURL: string | null
      },
      [string, string, string, number, string]
    >(
      `SELECT submission.task_id AS taskID,submission.action_id AS actionID,
              submission.submitted_at AS submittedAt,submission.submission_state AS state,
              coalesce(json_extract(delivery.observation_json,'$.pullRequestURL'),
                       delivery.pull_request_url) AS pullRequestURL
       FROM runner_pr_auto_merge_submissions submission
       JOIN runner_pr_deliveries delivery
         ON delivery.project_directory=submission.project_directory
        AND delivery.target_id=submission.target_id
       WHERE submission.project_directory=? AND submission.target_id=? AND submission.repository=?
         AND submission.pull_request_number=? AND submission.head=?
         AND submission.submission_state IN ('submitted','attempted')
         AND submission.confirmed_at IS NULL`,
    )
    .get(
      readback.projectDirectory,
      readback.targetID,
      readback.repository,
      readback.pullRequestNumber,
      readback.head,
    )
  if (!submission) return false
  // An acknowledged submission is evidence enough; a bare attempt needs the
  // verified merge to postdate it so an earlier merge is never attributed.
  if (submission.state === "attempted" && Date.parse(readback.mergedAt) < submission.submittedAt)
    return false
  const attention = {
    id: `auto-merge-completed:${submission.actionID}:${readback.targetID}:${readback.head}`,
    projectDirectory: readback.projectDirectory,
    targetID: readback.targetID,
    taskID: submission.taskID,
    pullRequestNumber: readback.pullRequestNumber,
    pullRequestURL: submission.pullRequestURL,
    kind: "autoMergeCompleted",
    brief: `GitHub confirmed the automatic merge of PR #${readback.pullRequestNumber}.`,
  }
  const updated = db
    .query(
      `UPDATE runner_pr_auto_merge_submissions
       SET submission_state='submitted',confirmed_at=?,merged_at=?,merge_commit=?,attention_json=?
       WHERE project_directory=? AND target_id=? AND repository=?
         AND pull_request_number=? AND head=?
         AND submission_state IN ('submitted','attempted') AND confirmed_at IS NULL`,
    )
    .run(
      now,
      readback.mergedAt,
      readback.mergeCommit,
      JSON.stringify(attention),
      readback.projectDirectory,
      readback.targetID,
      readback.repository,
      readback.pullRequestNumber,
      readback.head,
    )
  if (updated.changes !== 1) return false
  db.query(
    `INSERT OR IGNORE INTO runner_pr_auto_merge_completions(
       project_directory,action_id,action_json,created_at
     ) VALUES(?,?,?,?)`,
  ).run(readback.projectDirectory, attention.id, JSON.stringify(attention), now)
  return true
}
