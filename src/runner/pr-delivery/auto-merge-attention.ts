import type { Database } from "bun:sqlite"
import { z } from "zod"
import type { TaskRepository } from "../../storage.ts"
import type { GithubReviewFacts } from "./github-review.ts"
import { readReviewWatchIn } from "./review-watch.ts"

export type AutoMergeSubmission = {
  actionID: string
  taskID: string
  targetID: string
  repository: string
  pullRequestNumber: number
  head: string
}

type DeferredBaseline = { githubFenceAt: number; eventID: string }
type MutationReceipt = "merge" | "deferred"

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
      github_fence_at INTEGER,
      baseline_event_id TEXT,
      receipt_kind TEXT,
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
  // Never infer a receipt from generation-9/10 submitted rows. Already
  // recorded completions remain readable; unconfirmed rows stay unattributed.
  const columns = new Set(
    db
      .query<{ name: string }, []>(
        "SELECT name FROM pragma_table_info('runner_pr_auto_merge_submissions')",
      )
      .all()
      .map(({ name }) => name),
  )
  for (const [name, type] of [
    ["github_fence_at", "INTEGER"],
    ["baseline_event_id", "TEXT"],
    ["receipt_kind", "TEXT"],
  ] as const) {
    if (!columns.has(name))
      db.exec(`ALTER TABLE runner_pr_auto_merge_submissions ADD COLUMN ${name} ${type}`)
  }
  // A legacy cancellation could be a stale negative read or loss of an
  // acknowledgement. It is not the definitive refusal that now allows retry.
  if (!columns.has("receipt_kind"))
    db.exec(`UPDATE runner_pr_auto_merge_submissions SET submission_state='attempted'
      WHERE submission_state='cancelled' AND confirmed_at IS NULL`)
}

const githubTimestamp = z.iso.datetime()

function timestamp(value: string | null | undefined): number {
  return typeof value === "string" && githubTimestamp.safeParse(value).success
    ? Date.parse(value)
    : Number.NaN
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
  baseline?: DeferredBaseline,
): boolean {
  if (!targetMatchesSubmissionIn(db, projectDirectory, submission)) return false
  const inserted = db
    .query(
      `INSERT INTO runner_pr_auto_merge_submissions(
         project_directory,target_id,action_id,task_id,repository,
         pull_request_number,head,submitted_at,github_fence_at,baseline_event_id,submission_state
       ) VALUES(?,?,?,?,?,?,?,?,?,?, 'attempted')
       ON CONFLICT(project_directory,target_id,head) DO UPDATE SET
         action_id=excluded.action_id,task_id=excluded.task_id,repository=excluded.repository,
         pull_request_number=excluded.pull_request_number,submitted_at=excluded.submitted_at,
         github_fence_at=excluded.github_fence_at,baseline_event_id=excluded.baseline_event_id,
         submission_state='attempted',receipt_kind=NULL
       WHERE runner_pr_auto_merge_submissions.submission_state='cancelled'
         AND runner_pr_auto_merge_submissions.confirmed_at IS NULL`,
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
      baseline?.githubFenceAt ?? null,
      baseline?.eventID ?? null,
    )
  return inserted.changes === 1
}

export function recordAutoMergeAttempt(
  repository: TaskRepository,
  submission: AutoMergeSubmission,
  now = Date.now(),
  baseline?: DeferredBaseline,
): boolean {
  return repository.atomic((db) =>
    recordAutoMergeAttemptIn(db, repository.projectDirectory, submission, now, baseline),
  )
}

// The mutation receipt and verified delivery can arrive in either order.
function acceptAutoMergeSubmissionIn(
  db: Database,
  projectDirectory: string,
  submission: AutoMergeSubmission,
  receipt: MutationReceipt,
): boolean {
  const accepted =
    db
      .query(
        `UPDATE runner_pr_auto_merge_submissions
         SET submission_state='submitted',receipt_kind=?
         WHERE project_directory=? AND target_id=? AND repository=?
           AND pull_request_number=? AND head=?
           AND action_id=? AND submission_state IN ('attempted','submitted','cancelled')
           AND confirmed_at IS NULL AND (receipt_kind IS NULL OR receipt_kind=?)`,
      )
      .run(
        receipt,
        projectDirectory,
        submission.targetID,
        submission.repository,
        submission.pullRequestNumber,
        submission.head,
        submission.actionID,
        receipt,
      ).changes > 0 ||
    Boolean(
      db
        .query(
          `SELECT 1 FROM runner_pr_auto_merge_submissions
         WHERE project_directory=? AND target_id=? AND repository=?
           AND pull_request_number=? AND head=? AND action_id=?
           AND submission_state='submitted' AND receipt_kind=?`,
        )
        .get(
          projectDirectory,
          submission.targetID,
          submission.repository,
          submission.pullRequestNumber,
          submission.head,
          submission.actionID,
          receipt,
        ),
    )
  if (accepted) confirmPersistedAutoMergeIn(db, projectDirectory, submission.targetID)
  return accepted
}

export function acceptAutoMergeSubmission(
  repository: TaskRepository,
  submission: AutoMergeSubmission,
  receipt: MutationReceipt,
): boolean {
  return repository.atomic((db) =>
    acceptAutoMergeSubmissionIn(db, repository.projectDirectory, submission, receipt),
  )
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

export function observeDeferredSubmissionIn(
  db: Database,
  project: string,
  targetID: string,
  observation: Pick<AutoMergeSubmission, "repository" | "pullRequestNumber" | "head"> &
    Pick<GithubReviewFacts, "autoMergeEnabled" | "autoMergeTimeline">,
  now: number,
): void {
  if (observation.autoMergeEnabled !== false || !observation.autoMergeTimeline) return
  const row = db
    .query<DeferredBaseline, [string, string, string, string, number]>(
      `SELECT baseline_event_id AS eventID,github_fence_at AS githubFenceAt
     FROM runner_pr_auto_merge_submissions WHERE project_directory=? AND target_id=? AND head=?
       AND repository=? AND pull_request_number=? AND receipt_kind='deferred'
       AND submission_state='submitted' AND baseline_event_id IS NOT NULL AND github_fence_at IS NOT NULL`,
    )
    .get(project, targetID, observation.head, observation.repository, observation.pullRequestNumber)
  if (!row || !hasNewDisable(observation.autoMergeTimeline, row)) return
  db.query(
    `UPDATE runner_pr_auto_merge_submissions SET submission_state='disabled'
      WHERE project_directory=? AND target_id=? AND head=?`,
  ).run(project, targetID, observation.head)
  const watch = readReviewWatchIn(db, project, targetID)
  if (watch?.state !== "mergeReady" || watch.head !== observation.head) return
  db.query(
    `UPDATE runner_pr_review_actions
      SET disposition='manual',due_at=?,lease_owner=NULL,lease_until=NULL,
          action_json=json_set(action_json,'$.brief','GitHub disabled auto-merge. Inspect the PR before merging.')
      WHERE project_directory=? AND target_id=? AND id=?
        AND (disposition IS NULL OR disposition='submitted')`,
  ).run(now, project, targetID, watch.actionID)
}

function hasNewDisable(
  timeline: NonNullable<GithubReviewFacts["autoMergeTimeline"]>,
  baseline: DeferredBaseline,
): boolean {
  // The disable is a reason to hand back control, never proof of who enabled
  // or merged. Require an uninterrupted suffix of complete cycles after
  // the captured tail, or a complete history if the baseline was empty.
  const { events, hasPreviousPage } = timeline
  if (new Set(events.map(({ id }) => id)).size !== events.length) return false
  const anchor = baseline.eventID ? events.findIndex(({ id }) => id === baseline.eventID) : -1
  if (anchor === -1 && (baseline.eventID || hasPreviousPage)) return false
  const suffix = events.slice(anchor + 1)
  if (!suffix.length || suffix.length % 2 !== 0) return false
  const fenceSecond = Math.floor(baseline.githubFenceAt / 1000)
  const anchorSecond = anchor < 0 ? fenceSecond : eventSecond(events[anchor]!.createdAt)
  let previous = Math.max(fenceSecond, anchorSecond)
  return suffix.every(({ kind, createdAt }, index) => {
    const second = eventSecond(createdAt)
    if (kind !== (index % 2 === 0 ? "enabled" : "disabled") || !(second > previous)) return false
    previous = second
    return true
  })
}

function eventSecond(createdAt: string): number {
  return Math.floor(timestamp(createdAt) / 1000)
}

/**
 * Landing has its own containment verification. Only a receipt for an actual
 * merge mutation attributes it to LAZERS. PR state, event times and a
 * deferred-enable receipt lack a causal link to the merge.
 */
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
            delivery.current_merge_commit AS mergeCommit,submission.task_id AS taskID,
            submission.action_id AS actionID,
            coalesce(json_extract(delivery.observation_json,'$.pullRequestURL'),
                     delivery.pull_request_url) AS pullRequestURL
     FROM runner_pr_deliveries delivery
     JOIN runner_pr_auto_merge_submissions submission
       ON submission.project_directory=delivery.project_directory AND submission.target_id=delivery.target_id
      AND submission.repository=delivery.repository AND submission.pull_request_number=delivery.pull_request_number
      AND submission.head=delivery.current_head
     WHERE delivery.project_directory=? AND delivery.target_id=? AND delivery.state='merged'
       AND submission.submission_state='submitted' AND submission.receipt_kind='merge'
       AND submission.confirmed_at IS NULL`,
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
  taskID: string
  actionID: string
  pullRequestURL: string | null
}

function confirmAutoMergeIn(db: Database, readback: MergedDeliveryReadback, now: number): boolean {
  if (!Number.isFinite(timestamp(readback.mergedAt)) || !readback.mergeCommit) return false
  const attention = {
    id: `auto-merge-completed:${readback.actionID}:${readback.targetID}:${readback.head}`,
    projectDirectory: readback.projectDirectory,
    targetID: readback.targetID,
    taskID: readback.taskID,
    pullRequestNumber: readback.pullRequestNumber,
    pullRequestURL: readback.pullRequestURL,
    kind: "autoMergeCompleted",
    brief: `GitHub confirmed the automatic merge of PR #${readback.pullRequestNumber}.`,
  }
  const updated = db
    .query(
      `UPDATE runner_pr_auto_merge_submissions
       SET submission_state='submitted',confirmed_at=?,merged_at=?,merge_commit=?,attention_json=?
       WHERE project_directory=? AND target_id=? AND repository=?
         AND pull_request_number=? AND head=?
         AND submission_state='submitted' AND receipt_kind='merge' AND confirmed_at IS NULL`,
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
