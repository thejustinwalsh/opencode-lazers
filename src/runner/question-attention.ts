import type { Database } from "bun:sqlite"
import { schemaModules } from "../database-schema.ts"
import { isRecord } from "./runtime-helpers.ts"
import type { TaskRepository } from "../storage.ts"

export const questionReminderDelayMs = 60 * 60_000

type Reminder = { formID: string; sessionID: string; due: number }

export function installQuestionAttentionSchema(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runner_question_attention (
      project_directory TEXT NOT NULL,form_id TEXT NOT NULL,session_id TEXT NOT NULL,
      due_at INTEGER, PRIMARY KEY (project_directory,form_id)
    );
    CREATE INDEX IF NOT EXISTS runner_question_attention_due
      ON runner_question_attention(project_directory,due_at) WHERE due_at IS NOT NULL;
  `)
}

export class QuestionAttention {
  constructor(
    private readonly repository: TaskRepository,
    private readonly native: {
      pending(sessionID: string, formID: string): Promise<boolean>
      send(sessionID: string, id: string): Promise<void>
      clear(id: string): Promise<void>
    },
  ) {
    const schema = schemaModules["runner-question-attention"]
    repository.installSchema(
      "runner-question-attention",
      schema.generation,
      schema.tables,
      installQuestionAttentionSchema,
    )
  }

  observe(event: unknown) {
    if (!isRecord(event) || !isRecord(event.data)) return
    const payload = event.data
    const project = this.repository.projectDirectory
    if (event.type === "form.created" && isRecord(payload.form)) {
      const form = payload.form
      if (
        typeof form.id !== "string" ||
        typeof form.sessionID !== "string" ||
        !isRecord(form.metadata) ||
        form.metadata.kind !== "question"
      )
        return
      const { id, sessionID } = form
      this.repository.atomic((db) =>
        db
          .query("INSERT OR IGNORE INTO runner_question_attention VALUES(?,?,?,?)")
          .run(
            project,
            id,
            sessionID,
            (typeof event.created === "number" ? event.created : Date.now()) +
              questionReminderDelayMs,
          ),
      )
    } else if (
      (event.type === "form.replied" || event.type === "form.cancelled") &&
      typeof payload.id === "string" &&
      typeof payload.sessionID === "string"
    ) {
      const id = payload.id
      const removed = this.repository.atomic(
        (db) =>
          db
            .query(
              "DELETE FROM runner_question_attention WHERE project_directory=? AND form_id=? AND session_id=?",
            )
            .run(project, id, payload.sessionID as string).changes,
      )
      if (removed) void this.native.clear(this.notificationID(id)).catch(() => undefined)
    }
  }

  private notificationID(formID: string) {
    return "lazers-question-reminder:" + formID
  }

  async tick(now = Date.now()) {
    const project = this.repository.projectDirectory
    if (
      !this.repository.read((db) =>
        db
          .query(
            "SELECT 1 FROM runner_question_attention WHERE project_directory=? AND due_at<=? LIMIT 1",
          )
          .get(project, now),
      )
    )
      return
    // Claim a small batch and defer recovery if the native read or push fails.
    const rows = this.repository.atomic((db) =>
      db
        .query<Reminder, [number, string, number]>(
          `UPDATE runner_question_attention SET due_at=? WHERE project_directory=?2 AND form_id IN (
         SELECT form_id FROM runner_question_attention WHERE project_directory=?2 AND due_at<=?3
         ORDER BY due_at LIMIT 8
       ) RETURNING form_id AS formID,session_id AS sessionID,due_at AS due`,
        )
        .all(now + 5 * 60_000, project, now),
    )
    for (const row of rows) {
      try {
        const pending = await this.native.pending(row.sessionID, row.formID)
        if (!pending) {
          this.repository.atomic((db) =>
            db
              .query(
                "DELETE FROM runner_question_attention WHERE project_directory=? AND form_id=? AND due_at=?",
              )
              .run(project, row.formID, row.due),
          )
          continue
        }
        const current = () =>
          this.repository.read((db) =>
            db
              .query(
                "SELECT 1 FROM runner_question_attention WHERE project_directory=? AND form_id=? AND due_at=?",
              )
              .get(project, row.formID, row.due),
          )
        if (!current()) continue
        const id = this.notificationID(row.formID)
        await this.native.send(row.sessionID, id)
        const saved = this.repository.atomic(
          (db) =>
            db
              .query(
                "UPDATE runner_question_attention SET due_at=NULL WHERE project_directory=? AND form_id=? AND due_at=?",
              )
              .run(project, row.formID, row.due).changes,
        )
        if (!saved) await this.native.clear(id)
      } catch {
        // Leave the question scheduled for another native observation.
      }
    }
  }
}
