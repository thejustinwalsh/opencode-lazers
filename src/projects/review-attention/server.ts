import type { Database } from "bun:sqlite"
import { schemaModules } from "../../database-schema.ts"
import { landingBindingIn } from "../../runner/pr-delivery/landing-binding.ts"
import type { SchemaInstallationExtension } from "../../storage/installation/contract.ts"
import type { TaskRepository } from "../../storage.ts"
import {
  ReviewAttentionAction,
  type CompletionAttentionInput,
  type CompletionSweep,
} from "../contract.ts"

function installPendingAttention(db: Database) {
  if (
    db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_completion_attention_pending'",
      )
      .get()
  )
    return
  db.exec(`
    CREATE TABLE project_completion_attention_pending (
      project_directory TEXT NOT NULL,
      sequence INTEGER NOT NULL REFERENCES runner_pr_auto_merge_completions(sequence) ON DELETE CASCADE,
      PRIMARY KEY(project_directory,sequence)
    ) WITHOUT ROWID;
    CREATE INDEX project_completion_attention_pending_sequence
      ON project_completion_attention_pending(sequence);
    INSERT INTO project_completion_attention_pending(project_directory,sequence)
      SELECT project_directory,sequence FROM runner_pr_auto_merge_completions;
    CREATE TRIGGER project_completion_attention_enqueue
      AFTER INSERT ON runner_pr_auto_merge_completions
      BEGIN
        INSERT INTO project_completion_attention_pending VALUES(NEW.project_directory,NEW.sequence);
      END;
  `)
}

export const completionToastInstallation: SchemaInstallationExtension = {
  name: "project-completion-toast",
  ...schemaModules["project-completion-toast"],
  install: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_completion_toast_claims (
        project_directory TEXT NOT NULL,
        action_id TEXT NOT NULL,
        PRIMARY KEY(project_directory,action_id),
        FOREIGN KEY(project_directory,action_id)
          REFERENCES runner_pr_auto_merge_completions(project_directory,action_id) ON DELETE CASCADE
      ) WITHOUT ROWID;
    `)
    installPendingAttention(db)
  },
}

type CompletionRow = { sequence: number; action_json: string }

/** Follow a frozen frontier so continuous arrivals cannot postpone the next retry cycle. */
export function pendingAttentionPageIn(
  db: Database,
  project: string,
  floor: number,
  sweep: CompletionSweep,
) {
  const start = { after: floor, through: null }
  const through =
    sweep.through ??
    db
      .query<{ sequence: number }, [string, number]>(
        `SELECT sequence FROM project_completion_attention_pending
         WHERE project_directory=? AND sequence>? ORDER BY sequence DESC LIMIT 1`,
      )
      .get(project, floor)?.sequence
  if (through === undefined) return { completed: [], sweep: start }
  const completed = db
    .query<CompletionRow & { action_id: string }, [string, number, number]>(
      `SELECT pending.sequence, completion.action_id, completion.action_json
       FROM project_completion_attention_pending pending
       JOIN runner_pr_auto_merge_completions completion ON completion.sequence=pending.sequence
       WHERE pending.project_directory=? AND pending.sequence>? AND pending.sequence<=?
       ORDER BY pending.sequence LIMIT 101`,
    )
    .all(project, Math.max(floor, sweep.after), through)
  const more = completed.length > 100
  if (more) completed.pop()
  return {
    completed,
    sweep: more ? { after: completed.at(-1)!.sequence, through } : start,
  }
}

function completionIn(db: Database, project: string, input: CompletionAttentionInput) {
  if (input.projectDirectory !== project) return
  const row = db
    .query<CompletionRow, [string, string]>(
      `SELECT sequence,action_json FROM runner_pr_auto_merge_completions
       WHERE project_directory=? AND action_id=? AND json_valid(action_json)`,
    )
    .get(project, input.id)
  if (!row) return
  const action = ReviewAttentionAction.safeParse(JSON.parse(row.action_json))
  if (
    action.success &&
    action.data.kind === "autoMergeCompleted" &&
    action.data.projectDirectory === project &&
    action.data.id === input.id &&
    action.data.taskID === input.taskID &&
    action.data.targetID === input.targetID
  )
    return { action: action.data, sequence: row.sequence }
}

export function completionOwner(repository: TaskRepository, input: CompletionAttentionInput) {
  return repository.read((db) => {
    const project = repository.projectDirectory
    const completion = completionIn(db, project, input)?.action
    if (!completion) return
    return landingBindingIn(db, project, completion.targetID, completion.taskID)?.sessionID
  })
}

export function acknowledgeCompletionAttention(
  repository: TaskRepository,
  input: CompletionAttentionInput,
  signal?: AbortSignal,
) {
  return repository.atomicAsync((db) => {
    signal?.throwIfAborted()
    const project = repository.projectDirectory
    const completion = completionIn(db, project, input)
    if (!completion) return false
    return (
      db
        .query(
          "DELETE FROM project_completion_attention_pending WHERE project_directory=? AND sequence=?",
        )
        .run(project, completion.sequence).changes === 1
    )
  })
}

export function claimCompletionToast(repository: TaskRepository, input: CompletionAttentionInput) {
  return repository.atomicAsync((db) => {
    const project = repository.projectDirectory
    if (!completionIn(db, project, input)) return false
    // atomicAsync only resolves after COMMIT. A duplicate or a rolled-back write cannot win.
    return (
      db
        .query(
          `INSERT INTO project_completion_toast_claims(project_directory,action_id)
           VALUES(?,?) ON CONFLICT(project_directory,action_id) DO NOTHING`,
        )
        .run(project, input.id).changes === 1
    )
  })
}
