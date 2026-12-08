import type { Database } from "bun:sqlite"
import type { TaskRepository } from "../../storage.ts"
import { readReviewWatchIn } from "./review-watch.ts"

export type AutoMergeSubmission = {
  actionID: string
  operationActionID?: string
  taskID: string
  targetID: string
  repository: string
  pullRequestNumber: number
  head: string
}

export type AutoMergeReadback = {
  projectDirectory: string
  targetID: string
  repository: string
  pullRequestNumber: number
  pullRequestURL: string
  head: string
  mergedAt: string | null
  mergeCommit: string | null
}

export type AutoMergeStackMember = {
  number: number
  branch: string
  head: string
}

type StackLandedMember = {
  repository: string
  number: number
  url: string
  state: "OPEN" | "MERGED" | "CLOSED"
  branch: string
  base: string
  head: string
  mergedAt: string | null
  mergeCommit?: string | null
}

const MAX_AUTO_MERGE_STACK_MEMBERS = 100

export function installAutoMergeAttentionSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runner_pr_auto_merge_submissions (
      project_directory TEXT NOT NULL,
      target_id TEXT NOT NULL,
      action_id TEXT NOT NULL,
      operation_action_id TEXT,
      task_id TEXT NOT NULL,
      repository TEXT NOT NULL,
      pull_request_number INTEGER NOT NULL,
      head TEXT NOT NULL,
      submitted_at INTEGER NOT NULL,
      submission_state TEXT NOT NULL DEFAULT 'unverified',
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
  `)
  const columns = new Set(
    db
      .query<{ name: string }, []>("PRAGMA table_info('runner_pr_auto_merge_submissions')")
      .all()
      .map((column) => column.name),
  )
  if (!columns.has("submission_state"))
    db.exec(
      "ALTER TABLE runner_pr_auto_merge_submissions ADD COLUMN submission_state TEXT NOT NULL DEFAULT 'unverified'",
    )
  if (!columns.has("operation_action_id"))
    db.exec("ALTER TABLE runner_pr_auto_merge_submissions ADD COLUMN operation_action_id TEXT")
  if (!columns.has("enabled_at"))
    db.exec("ALTER TABLE runner_pr_auto_merge_submissions ADD COLUMN enabled_at TEXT")
  db.exec(`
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
  const operationActionID = submission.operationActionID ?? submission.actionID
  const prior = db
    .query<
      {
        state: string
        operationActionID: string | null
        actionID: string
        confirmedAt: number | null
      },
      [string, string, string]
    >(
      `SELECT submission_state AS state,operation_action_id AS operationActionID,
              action_id AS actionID,confirmed_at AS confirmedAt
       FROM runner_pr_auto_merge_submissions
       WHERE project_directory=? AND target_id=? AND head=?`,
    )
    .get(projectDirectory, submission.targetID, submission.head)
  if (prior?.confirmedAt !== null && prior?.confirmedAt !== undefined) return false
  if (
    prior?.state === "submitted" ||
    (prior?.state === "attempted" && prior.operationActionID !== operationActionID)
  )
    return false
  if (prior?.state === "attempted" && prior.actionID !== submission.actionID) return false
  const inserted = db
    .query(
      `INSERT INTO runner_pr_auto_merge_submissions(
         project_directory,target_id,action_id,operation_action_id,task_id,repository,
         pull_request_number,head,submitted_at,submission_state,enabled_at
       ) VALUES(?,?,?,?,?,?,?,?,?,'attempted',NULL)
       ON CONFLICT(project_directory,target_id,head) DO UPDATE SET
         action_id=excluded.action_id,operation_action_id=excluded.operation_action_id,
         task_id=excluded.task_id,repository=excluded.repository,
         pull_request_number=excluded.pull_request_number,submitted_at=excluded.submitted_at,
         submission_state='attempted',enabled_at=NULL
       WHERE runner_pr_auto_merge_submissions.submission_state IN ('attempted','cancelled','unverified')`,
    )
    .run(
      projectDirectory,
      submission.targetID,
      submission.actionID,
      operationActionID,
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

function acceptAutoMergeSubmissionIn(
  db: Database,
  projectDirectory: string,
  submission: AutoMergeSubmission,
  enabledAt: string | null = null,
): boolean {
  return (
    db
      .query(
        `UPDATE runner_pr_auto_merge_submissions
         SET submission_state='submitted',enabled_at=coalesce(?,enabled_at)
         WHERE project_directory=? AND target_id=? AND repository=?
           AND pull_request_number=? AND head=?
           AND action_id=? AND operation_action_id=?
           AND submission_state IN ('attempted','submitted') AND confirmed_at IS NULL`,
      )
      .run(
        enabledAt,
        projectDirectory,
        submission.targetID,
        submission.repository,
        submission.pullRequestNumber,
        submission.head,
        submission.actionID,
        submission.operationActionID ?? submission.actionID,
      ).changes > 0 ||
    Boolean(
      db
        .query(
          `SELECT 1 FROM runner_pr_auto_merge_submissions
         WHERE project_directory=? AND target_id=? AND repository=?
           AND pull_request_number=? AND head=? AND action_id=?
           AND operation_action_id=? AND submission_state='submitted'`,
        )
        .get(
          projectDirectory,
          submission.targetID,
          submission.repository,
          submission.pullRequestNumber,
          submission.head,
          submission.actionID,
          submission.operationActionID ?? submission.actionID,
        ),
    )
  )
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

export function acceptAutoMergeFromReadback(
  repository: TaskRepository,
  submission: AutoMergeSubmission,
  enabledAt: string | null,
): boolean {
  const observedAt = enabledAt === null ? Number.NaN : Date.parse(enabledAt)
  if (!Number.isFinite(observedAt)) return false
  return repository.atomic((db) => {
    const row = db
      .query<
        { state: string; submittedAt: number; actionID: string; operationActionID: string | null },
        [string, string, string]
      >(
        `SELECT submission_state AS state,submitted_at AS submittedAt,action_id AS actionID,
                operation_action_id AS operationActionID
         FROM runner_pr_auto_merge_submissions
         WHERE project_directory=? AND target_id=? AND head=?`,
      )
      .get(repository.projectDirectory, submission.targetID, submission.head)
    if (
      !row ||
      row.state !== "attempted" ||
      row.actionID !== submission.actionID ||
      row.operationActionID !== (submission.operationActionID ?? submission.actionID) ||
      observedAt < row.submittedAt
    )
      return false
    return acceptAutoMergeSubmissionIn(db, repository.projectDirectory, submission, enabledAt)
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
       AND submission_state IN ('attempted','submitted') AND confirmed_at IS NULL`,
  ).run(projectDirectory, targetID, head)
}

export function recordAutoMergeStackAttemptsIn(
  db: Database,
  projectDirectory: string,
  repository: string,
  operationActionID: string,
  members: readonly AutoMergeStackMember[],
  now: number,
): void {
  if (members.length > MAX_AUTO_MERGE_STACK_MEMBERS)
    throw new Error("The automatic stack merge exceeds the retained member limit")
  const sources = members.map((member) =>
    recordAutoMergeStackMemberIn(db, projectDirectory, repository, operationActionID, member, now),
  )
  if (!sources.some((source) => source.actionID === operationActionID))
    throw new Error("The automatic stack operation is not owned by its PR Watch action")
}

function recordAutoMergeStackMemberIn(
  db: Database,
  projectDirectory: string,
  repository: string,
  operationActionID: string,
  member: AutoMergeStackMember,
  now: number,
): AutoMergeSubmission {
  const targets = db
    .query<{ targetID: string; taskID: string | null }, [string, string, number, string, string]>(
      `SELECT target_id AS targetID,landing_task_id AS taskID
       FROM code_review_integration_targets
       WHERE project_directory=? AND repository=?
          AND json_extract(pull_request_json,'$.number')=? AND observed_head=? AND branch=?
       ORDER BY updated_at DESC,target_id LIMIT 2`,
    )
    .all(projectDirectory, repository, member.number, member.head, member.branch)
  if (targets.length !== 1)
    throw new Error(`PR #${member.number} is not uniquely enrolled at this head`)
  const target = targets[0]!
  const watch = readReviewWatchIn(db, projectDirectory, target.targetID)
  if (!watch || watch.state !== "mergeReady" || watch.head !== member.head || !watch.actionID)
    throw new Error(`PR #${member.number} has no current PR Watch merge action`)
  const action = stackMemberReviewActionIn(db, projectDirectory, target.targetID, watch.actionID)
  const taskID = typeof action.taskID === "string" ? action.taskID : target.taskID
  const submission: AutoMergeSubmission = {
    actionID: watch.actionID,
    operationActionID,
    taskID: taskID ?? "",
    targetID: target.targetID,
    repository,
    pullRequestNumber: member.number,
    head: member.head,
  }
  if (
    !matchesStackMemberReviewAction(action, watch.actionID, member, target.targetID, taskID) ||
    !submission.taskID ||
    !recordAutoMergeAttemptIn(db, projectDirectory, submission, now)
  )
    throw new Error(`PR #${member.number} could not be bound to its current automatic merge action`)
  return submission
}

function stackMemberReviewActionIn(
  db: Database,
  projectDirectory: string,
  targetID: string,
  actionID: string,
): Record<string, unknown> {
  const row = db
    .query<{ action_json: string }, [string, string, string]>(
      `SELECT action_json FROM runner_pr_review_actions
       WHERE project_directory=? AND target_id=? AND id=? AND disposition IS NULL`,
    )
    .get(projectDirectory, targetID, actionID)
  if (!row) throw new Error("The current PR Watch review action was not found")
  try {
    return JSON.parse(row.action_json) as Record<string, unknown>
  } catch {
    throw new Error("The current PR Watch review action is malformed")
  }
}

function matchesStackMemberReviewAction(
  action: Record<string, unknown>,
  actionID: string,
  member: AutoMergeStackMember,
  targetID: string,
  taskID: string | null,
): boolean {
  return (
    action.id === actionID &&
    action.targetID === targetID &&
    action.taskID === taskID &&
    action.kind === "mergeReady" &&
    action.head === member.head &&
    action.pullRequestNumber === member.number
  )
}

export function markAutoMergeStackSubmittedIn(
  db: Database,
  projectDirectory: string,
  repository: string,
  operationActionID: string,
  members: readonly AutoMergeStackMember[],
): void {
  for (const member of members) {
    const row = db
      .query<
        { targetID: string; actionID: string; taskID: string },
        [string, string, number, string, string]
      >(
        `SELECT target_id AS targetID,action_id AS actionID,task_id AS taskID
         FROM runner_pr_auto_merge_submissions
         WHERE project_directory=? AND repository=? AND pull_request_number=? AND head=?
           AND operation_action_id=? AND submission_state='attempted'`,
      )
      .get(projectDirectory, repository, member.number, member.head, operationActionID)
    if (!row) throw new Error(`PR #${member.number} lost its automatic stack submission record`)
    const accepted = acceptAutoMergeSubmissionIn(db, projectDirectory, {
      actionID: row.actionID,
      operationActionID,
      taskID: row.taskID,
      targetID: row.targetID,
      repository,
      pullRequestNumber: member.number,
      head: member.head,
    })
    if (!accepted)
      throw new Error(`PR #${member.number} could not record its automatic stack submission`)
  }
}

export function acceptAutoMergeStackIn(
  db: Database,
  projectDirectory: string,
  repository: string,
  operationActionID: string,
  members: readonly StackLandedMember[],
  now: number,
): number {
  if (members.length > MAX_AUTO_MERGE_STACK_MEMBERS)
    throw new Error("The automatic stack merge exceeds the retained member limit")
  const submissions = db
    .query<
      {
        targetID: string
        actionID: string
        taskID: string
        pullRequestNumber: number
        head: string
        state: string
      },
      [string, string, string, number]
    >(
      `SELECT target_id AS targetID,action_id AS actionID,task_id AS taskID,
              pull_request_number AS pullRequestNumber,head,submission_state AS state
        FROM runner_pr_auto_merge_submissions
        WHERE project_directory=? AND repository=? AND operation_action_id=?
          AND submission_state IN ('attempted','submitted') AND confirmed_at IS NULL
        LIMIT ?`,
    )
    .all(projectDirectory, repository, operationActionID, MAX_AUTO_MERGE_STACK_MEMBERS + 1)
  if (submissions.length > MAX_AUTO_MERGE_STACK_MEMBERS)
    throw new Error("The automatic stack merge exceeds the retained member limit")
  let confirmed = 0
  for (const row of submissions) {
    const member = members.find(
      (candidate) =>
        candidate.repository === repository &&
        candidate.number === row.pullRequestNumber &&
        candidate.head === row.head &&
        candidate.branch ===
          db
            .query<{ branch: string }, [string, string]>(
              `SELECT branch FROM code_review_integration_targets
               WHERE project_directory=? AND target_id=?`,
            )
            .get(projectDirectory, row.targetID)?.branch,
    )
    if (!member || member.state !== "MERGED" || !member.mergedAt || !member.mergeCommit) continue
    const submission: AutoMergeSubmission = {
      actionID: row.actionID,
      operationActionID,
      taskID: row.taskID,
      targetID: row.targetID,
      repository,
      pullRequestNumber: row.pullRequestNumber,
      head: row.head,
    }
    acceptAutoMergeSubmissionIn(db, projectDirectory, submission)
    if (
      confirmAutoMergeIn(
        db,
        {
          projectDirectory,
          targetID: row.targetID,
          repository,
          pullRequestNumber: member.number,
          pullRequestURL: member.url,
          head: member.head,
          mergedAt: member.mergedAt,
          mergeCommit: member.mergeCommit,
        },
        now,
      )
    )
      confirmed++
  }
  return confirmed
}

export function confirmAutoMergeIn(
  db: Database,
  readback: AutoMergeReadback,
  now: number,
): boolean {
  if (!readback.mergedAt || !readback.mergeCommit) return false
  const submission = db
    .query<
      { taskID: string; actionID: string; operationActionID: string | null },
      [string, string, string, number, string]
    >(
      `SELECT task_id AS taskID,action_id AS actionID,operation_action_id AS operationActionID
       FROM runner_pr_auto_merge_submissions
       WHERE project_directory=? AND target_id=? AND repository=?
         AND pull_request_number=? AND head=? AND submission_state='submitted'
         AND attention_json IS NULL`,
    )
    .get(
      readback.projectDirectory,
      readback.targetID,
      readback.repository,
      readback.pullRequestNumber,
      readback.head,
    )
  if (!submission) return false
  const attention = {
    id: `auto-merge-completed:${submission.actionID}:${readback.targetID}:${readback.head}`,
    projectDirectory: readback.projectDirectory,
    targetID: readback.targetID,
    taskID: submission.taskID,
    pullRequestNumber: readback.pullRequestNumber,
    pullRequestURL: readback.pullRequestURL,
    kind: "autoMergeCompleted",
    brief: `GitHub confirmed the automatic merge of PR #${readback.pullRequestNumber}.`,
  }
  const updated = db
    .query(
      `UPDATE runner_pr_auto_merge_submissions
       SET confirmed_at=?,merged_at=?,merge_commit=?,attention_json=?
       WHERE project_directory=? AND target_id=? AND repository=?
         AND pull_request_number=? AND head=? AND submission_state='submitted'
         AND attention_json IS NULL`,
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
