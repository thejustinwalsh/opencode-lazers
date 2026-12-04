import type { Database } from "bun:sqlite"

/** The durable candidate identity for one completion-tool input. */
export type CommitHandoffRecord = {
  handoffID: string
  attemptID: string
  assignmentID: string
  inputID: string
  /** Native completion call that authored this selected candidate. */
  submissionCallID?: string | null
  sourceHead: string
  selectedCommit: string
  checkedCommit: string | null
  finalCommit: string | null
  commitMessage: string | null
  selectedPaths: string[]
  excludedPaths: string[]
  /** Requested native leaf persisted before creation is acknowledged. */
  requestedWorkspace?: string | null
  checkedWorkspace: string | null
  /** Native resources kept for cleanup after a replacement submission. */
  retiredWorkspaces?: string[]
  terminalEvent: "JEV_ACCEPTED" | "JEV_REQUESTED_REVISION" | null
  terminalFeedback: string | null
  terminalScore: number | null
  createdAt: number
  updatedAt: number
}

/** Installable by RunnerStore so existing databases upgrade without a separate migration. */
export function installCommitHandoffSchema(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runner_commit_handoffs (
      attempt_id TEXT NOT NULL,
      assignment_id TEXT NOT NULL,
      input_id TEXT NOT NULL,
      submission_call_id TEXT,
      source_head TEXT NOT NULL,
      selected_commit TEXT NOT NULL,
      checked_commit TEXT,
      final_commit TEXT,
      commit_message TEXT,
      excluded_paths TEXT NOT NULL DEFAULT '[]',
      requested_workspace TEXT,
      checked_workspace TEXT,
      retired_workspaces TEXT NOT NULL DEFAULT '[]',
      selected_paths TEXT NOT NULL DEFAULT '[]',
      handoff_id TEXT NOT NULL,
      terminal_event TEXT,
      terminal_feedback TEXT,
      terminal_score REAL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (attempt_id, assignment_id, input_id),
      UNIQUE (handoff_id)
    );
    CREATE INDEX IF NOT EXISTS runner_commit_handoffs_final
      ON runner_commit_handoffs(attempt_id, updated_at);
  `)
}

type HandoffKey = Pick<CommitHandoffRecord, "attemptID" | "assignmentID" | "inputID">
type PathColumns = "selectedPaths" | "excludedPaths" | "retiredWorkspaces"
type CommitHandoffRow = Omit<CommitHandoffRecord, PathColumns> & Record<PathColumns, string>

function recordFromRow(row: CommitHandoffRow): CommitHandoffRecord {
  return {
    ...row,
    selectedPaths: JSON.parse(row.selectedPaths),
    excludedPaths: JSON.parse(row.excludedPaths),
    retiredWorkspaces: JSON.parse(row.retiredWorkspaces),
  }
}

const SELECT = `SELECT attempt_id AS attemptID, assignment_id AS assignmentID, input_id AS inputID,
  source_head AS sourceHead, selected_commit AS selectedCommit, checked_commit AS checkedCommit,
  final_commit AS finalCommit, commit_message AS commitMessage, selected_paths AS selectedPaths,
  excluded_paths AS excludedPaths, requested_workspace AS requestedWorkspace, checked_workspace AS checkedWorkspace, retired_workspaces AS retiredWorkspaces,
  handoff_id AS handoffID, submission_call_id AS submissionCallID, terminal_event AS terminalEvent,
  terminal_feedback AS terminalFeedback, terminal_score AS terminalScore, created_at AS createdAt,
  updated_at AS updatedAt FROM runner_commit_handoffs`

export function readCommitHandoff(db: Database, key: HandoffKey): CommitHandoffRecord | undefined {
  const row = db
    .query<CommitHandoffRow, [string, string, string]>(
      `${SELECT} WHERE attempt_id=? AND assignment_id=? AND input_id=?`,
    )
    .get(key.attemptID, key.assignmentID, key.inputID)
  return row ? recordFromRow(row) : undefined
}

export function latestCommitHandoff(
  db: Database,
  key: Pick<CommitHandoffRecord, "attemptID" | "assignmentID">,
): CommitHandoffRecord | undefined {
  const row = db
    .query<CommitHandoffRow, [string, string]>(
      `${SELECT} WHERE attempt_id=? AND assignment_id=? ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(key.attemptID, key.assignmentID)
  return row ? recordFromRow(row) : undefined
}

export function upsertCommitHandoff(
  db: Database,
  input: Omit<CommitHandoffRecord, "createdAt" | "updatedAt" | "selectedPaths"> & {
    selectedPaths?: string[]
  },
  now = Date.now(),
): CommitHandoffRecord {
  const old = readCommitHandoff(db, input)
  const createdAt = old?.createdAt ?? now
  db.query(
    `INSERT INTO runner_commit_handoffs
      (attempt_id,assignment_id,input_id,source_head,selected_commit,checked_commit,final_commit,
       commit_message,selected_paths,excluded_paths,requested_workspace,checked_workspace,retired_workspaces,handoff_id,submission_call_id,
       terminal_event,terminal_feedback,terminal_score,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(attempt_id,assignment_id,input_id) DO UPDATE SET
       source_head=excluded.source_head, selected_commit=excluded.selected_commit,
       checked_commit=excluded.checked_commit, final_commit=excluded.final_commit,
       commit_message=excluded.commit_message, selected_paths=excluded.selected_paths,
       excluded_paths=excluded.excluded_paths,
       requested_workspace=excluded.requested_workspace,
       checked_workspace=excluded.checked_workspace, retired_workspaces=excluded.retired_workspaces,
       handoff_id=excluded.handoff_id,
       submission_call_id=excluded.submission_call_id,
       terminal_event=excluded.terminal_event, terminal_feedback=excluded.terminal_feedback,
       terminal_score=excluded.terminal_score, updated_at=excluded.updated_at`,
  ).run(
    input.attemptID,
    input.assignmentID,
    input.inputID,
    input.sourceHead,
    input.selectedCommit,
    input.checkedCommit,
    input.finalCommit,
    input.commitMessage,
    JSON.stringify(input.selectedPaths ?? []),
    JSON.stringify(input.excludedPaths),
    input.requestedWorkspace ?? null,
    input.checkedWorkspace,
    JSON.stringify(input.retiredWorkspaces ?? []),
    input.handoffID,
    input.submissionCallID ?? null,
    input.terminalEvent,
    input.terminalFeedback,
    input.terminalScore,
    createdAt,
    now,
  )
  return { ...input, selectedPaths: input.selectedPaths ?? [], createdAt, updatedAt: now }
}

/** Update the selection inside the calling transition’s transaction. */
export function updateCommitHandoff(
  db: Database,
  key: HandoffKey,
  patch: Partial<
    Pick<
      CommitHandoffRecord,
      | "checkedCommit"
      | "finalCommit"
      | "commitMessage"
      | "checkedWorkspace"
      | "requestedWorkspace"
      | "submissionCallID"
      | "retiredWorkspaces"
      | "terminalEvent"
      | "terminalFeedback"
      | "terminalScore"
    >
  >,
  now = Date.now(),
): CommitHandoffRecord | undefined {
  const current = readCommitHandoff(db, key)
  if (!current) return undefined
  const next = { ...current, ...patch, updatedAt: now }
  return upsertCommitHandoff(db, next, now)
}

/** Preserve the candidate identity when a native restart rebinds the same route to a new input. */
export function rebindCommitHandoff(
  db: Database,
  oldKey: HandoffKey,
  newKey: HandoffKey,
): CommitHandoffRecord | undefined {
  const old = readCommitHandoff(db, oldKey)
  if (!old) return undefined
  db.query(
    `UPDATE runner_commit_handoffs SET attempt_id=?,assignment_id=?,input_id=?,updated_at=?
     WHERE attempt_id=? AND assignment_id=? AND input_id=?`,
  ).run(
    newKey.attemptID,
    newKey.assignmentID,
    newKey.inputID,
    Date.now(),
    oldKey.attemptID,
    oldKey.assignmentID,
    oldKey.inputID,
  )
  return readCommitHandoff(db, newKey)
}
