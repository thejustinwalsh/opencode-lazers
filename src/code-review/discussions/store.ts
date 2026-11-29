import type { Database } from "bun:sqlite"
import { schemaModules } from "../../database-schema.ts"
import { fingerprint } from "../../identity.ts"
import { lifecycleTransition } from "../../runner/lifecycle-machines.ts"
import type { TaskRepository } from "../../storage.ts"
import { assertSameGoalCorrection } from "./correction-link.ts"
import {
  CodeReviewAnchorSchema,
  CodeReviewCommentSchema,
  CodeReviewThreadSchema,
  type CodeReviewComment,
  type CodeReviewThread,
} from "./contract.ts"
import type { CodeReviewAnchor } from "./contract.ts"
import { redactReviewText } from "./privacy.ts"

const MODULE = schemaModules["code-review-discussions"]

export type DiscussionCursor = { createdAt: number; commentID: string }
export type DiscussionRequest = {
  sessionID: string
  requestID: string
  operation: "createThread" | "appendComment" | "setThreadState" | "linkCorrection"
  payload: unknown
}

export function installCodeReviewDiscussionSchema(db: Database): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS code_review_discussion_threads (
        project_directory TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        comparison_id TEXT NOT NULL,
        side TEXT NOT NULL,
        path TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('open','resolved')),
        revision INTEGER NOT NULL CHECK(revision > 0),
        correction_task_id TEXT,
        anchor_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(project_directory,thread_id)
      );
      CREATE INDEX IF NOT EXISTS code_review_discussion_threads_task_page
        ON code_review_discussion_threads(project_directory,task_id,created_at,thread_id);
      CREATE INDEX IF NOT EXISTS code_review_discussion_threads_comparison
        ON code_review_discussion_threads(project_directory,task_id,comparison_id,created_at,thread_id);
      CREATE TABLE IF NOT EXISTS code_review_discussion_comments (
        project_directory TEXT NOT NULL,
        comment_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        author_session_id TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(project_directory,comment_id),
        FOREIGN KEY(project_directory,thread_id)
          REFERENCES code_review_discussion_threads(project_directory,thread_id)
      );
      CREATE INDEX IF NOT EXISTS code_review_discussion_comments_page
        ON code_review_discussion_comments(project_directory,thread_id,created_at,comment_id);
      CREATE TABLE IF NOT EXISTS code_review_discussion_requests (
        project_directory TEXT NOT NULL,
        session_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        input_fingerprint TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(project_directory,session_id,request_id)
      );
    `)
}

type ThreadRow = {
  thread_id: string
  project_directory: string
  task_id: string
  comparison_id: string
  side: string
  path: string
  anchor_json: string
  state: string
  revision: number
  correction_task_id: string | null
  created_at: number
  updated_at: number
}

type CommentRow = {
  comment_id: string
  thread_id: string
  body: string
  author_session_id: string
  created_at: number
}

function threadOf(row: ThreadRow): CodeReviewThread {
  const anchor = CodeReviewAnchorSchema.parse(JSON.parse(row.anchor_json))
  return CodeReviewThreadSchema.parse({
    id: row.thread_id,
    projectID: anchor.source.projectID,
    taskID: row.task_id,
    anchor,
    state: row.state,
    revision: row.revision,
    correctionTaskID: row.correction_task_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

function commentOf(row: CommentRow): CodeReviewComment {
  return CodeReviewCommentSchema.parse({
    id: row.comment_id,
    threadID: row.thread_id,
    body: row.body,
    authorSessionID: row.author_session_id,
    createdAt: row.created_at,
  })
}

function inputFingerprint(request: DiscussionRequest): string {
  return fingerprint({ operation: request.operation, payload: request.payload })
}

function resultIn(db: Database, projectDirectory: string, request: DiscussionRequest) {
  const row = db
    .query<
      { operation: string; input_fingerprint: string; result_json: string },
      [string, string, string]
    >(
      `SELECT operation,input_fingerprint,result_json FROM code_review_discussion_requests
       WHERE project_directory=? AND session_id=? AND request_id=?`,
    )
    .get(projectDirectory, request.sessionID, request.requestID)
  if (!row) return undefined
  if (row.operation !== request.operation || row.input_fingerprint !== inputFingerprint(request))
    throw new Error("Discussion requestID was already used with different input")
  return JSON.parse(row.result_json) as unknown
}

function rememberIn(
  db: Database,
  projectDirectory: string,
  request: DiscussionRequest,
  result: unknown,
  now: number,
): void {
  db.query(
    `INSERT INTO code_review_discussion_requests(
       project_directory,session_id,request_id,operation,input_fingerprint,result_json,created_at
     ) VALUES(?,?,?,?,?,?,?)`,
  ).run(
    projectDirectory,
    request.sessionID,
    request.requestID,
    request.operation,
    inputFingerprint(request),
    JSON.stringify(result),
    now,
  )
}

export class CodeReviewDiscussionStore {
  constructor(
    readonly repository: TaskRepository,
    private readonly now: () => number = Date.now,
    private readonly uuid: () => string = () => crypto.randomUUID(),
  ) {
    repository.installSchema(
      "code-review-discussions",
      MODULE.generation,
      MODULE.tables,
      installCodeReviewDiscussionSchema,
    )
  }

  /** A replay lookup lets callers return an existing write without rereading pinned source. */
  replay<T>(request: DiscussionRequest): T | undefined {
    const result = this.repository.read((db) =>
      resultIn(db, this.repository.projectDirectory, request),
    )
    return result as T | undefined
  }

  thread(threadID: string): CodeReviewThread | undefined {
    const row = this.repository.read((db) => this.threadRowIn(db, threadID))
    return row ? threadOf(row) : undefined
  }

  threadRowIn(db: Database, threadID: string): ThreadRow | undefined {
    return (
      db
        .query<ThreadRow, [string, string]>(
          `SELECT thread_id,project_directory,task_id,comparison_id,side,path,anchor_json,state,
                revision,correction_task_id,created_at,updated_at
         FROM code_review_discussion_threads WHERE project_directory=? AND thread_id=?`,
        )
        .get(this.repository.projectDirectory, threadID) ?? undefined
    )
  }

  comments(
    threadID: string,
    limit: number,
    cursor?: DiscussionCursor,
  ): { comments: CodeReviewComment[]; nextCursor: DiscussionCursor | null } {
    const page = this.repository.read((db) =>
      db
        .query<CommentRow, [string, string, number, number, string, number]>(
          `SELECT comment_id,thread_id,body,author_session_id,created_at
           FROM code_review_discussion_comments
           WHERE project_directory=? AND thread_id=?
             AND (created_at>? OR (created_at=? AND comment_id>?))
           ORDER BY created_at,comment_id LIMIT ?`,
        )
        .all(
          this.repository.projectDirectory,
          threadID,
          cursor?.createdAt ?? -1,
          cursor?.createdAt ?? -1,
          cursor?.commentID ?? "",
          limit + 1,
        ),
    )
    const comments = page.slice(0, limit).map(commentOf)
    const last = comments.at(-1)
    return {
      comments,
      nextCursor:
        page.length > limit && last ? { createdAt: last.createdAt, commentID: last.id } : null,
    }
  }

  latestComments(
    threadID: string,
    limit: number,
  ): {
    comments: CodeReviewComment[]
    omitted: number
  } {
    const selected = this.repository.read((db) => {
      const count =
        db
          .query<{ count: number }, [string, string]>(
            `SELECT count(*) AS count FROM code_review_discussion_comments
             WHERE project_directory=? AND thread_id=?`,
          )
          .get(this.repository.projectDirectory, threadID)?.count ?? 0
      const rows = db
        .query<CommentRow, [string, string, number]>(
          `SELECT comment_id,thread_id,body,author_session_id,created_at
           FROM code_review_discussion_comments
           WHERE project_directory=? AND thread_id=?
           ORDER BY created_at DESC,comment_id DESC LIMIT ?`,
        )
        .all(this.repository.projectDirectory, threadID, limit)
      return { count, rows }
    })
    return {
      comments: selected.rows.reverse().map(commentOf),
      omitted: Math.max(0, selected.count - selected.rows.length),
    }
  }

  createThread(input: {
    threadID: string
    sessionID: string
    requestID: string
    payload: unknown
    anchor: CodeReviewAnchor
    comment?: string
  }): CodeReviewThread {
    const request: DiscussionRequest = {
      sessionID: input.sessionID,
      requestID: input.requestID,
      operation: "createThread",
      payload: input.payload,
    }
    const now = this.now()
    return this.repository.atomic((db) => {
      const replay = resultIn(db, this.repository.projectDirectory, request)
      if (replay !== undefined) return CodeReviewThreadSchema.parse(replay)
      const anchor = redactAnchor(input.anchor)
      const thread = CodeReviewThreadSchema.parse({
        id: input.threadID,
        projectID: anchor.source.projectID,
        taskID: anchor.source.taskID,
        anchor,
        state: "open",
        revision: 1,
        correctionTaskID: null,
        createdAt: now,
        updatedAt: now,
      })
      db.query(
        `INSERT INTO code_review_discussion_threads(
           project_directory,thread_id,task_id,comparison_id,side,path,state,revision,
           correction_task_id,anchor_json,created_at,updated_at
         ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        this.repository.projectDirectory,
        thread.id,
        thread.taskID,
        anchor.source.comparisonID,
        anchor.source.side,
        anchor.source.path,
        thread.state,
        thread.revision,
        thread.correctionTaskID,
        JSON.stringify(anchor),
        now,
        now,
      )
      if (input.comment !== undefined)
        this.insertCommentIn(db, thread.id, input.sessionID, input.comment, now)
      rememberIn(db, this.repository.projectDirectory, request, thread, now)
      return thread
    })
  }

  appendComment(input: {
    threadID: string
    sessionID: string
    requestID: string
    payload: unknown
    body: string
  }): CodeReviewComment {
    const request: DiscussionRequest = {
      sessionID: input.sessionID,
      requestID: input.requestID,
      operation: "appendComment",
      payload: input.payload,
    }
    const now = this.now()
    return this.repository.atomic((db) => {
      const replay = resultIn(db, this.repository.projectDirectory, request)
      if (replay !== undefined) return CodeReviewCommentSchema.parse(replay)
      if (!this.threadRowIn(db, input.threadID)) throw new Error("Review thread is unavailable")
      const comment = this.insertCommentIn(db, input.threadID, input.sessionID, input.body, now)
      rememberIn(db, this.repository.projectDirectory, request, comment, now)
      return comment
    })
  }

  setThreadState(input: {
    threadID: string
    sessionID: string
    requestID: string
    payload: unknown
    state: "open" | "resolved"
    expectedRevision: number
  }):
    | { status: "updated"; thread: CodeReviewThread }
    | { status: "conflict"; current: CodeReviewThread } {
    const request: DiscussionRequest = {
      sessionID: input.sessionID,
      requestID: input.requestID,
      operation: "setThreadState",
      payload: input.payload,
    }
    const now = this.now()
    return this.repository.atomic((db) => {
      const replay = resultIn(db, this.repository.projectDirectory, request)
      if (replay !== undefined)
        return replay as
          | { status: "updated"; thread: CodeReviewThread }
          | { status: "conflict"; current: CodeReviewThread }
      const row = this.threadRowIn(db, input.threadID)
      if (!row) throw new Error("Review thread is unavailable")
      const current = threadOf(row)
      if (current.revision !== input.expectedRevision) {
        const result = { status: "conflict" as const, current }
        rememberIn(db, this.repository.projectDirectory, request, result, now)
        return result
      }
      if (current.state === input.state) {
        const result = { status: "updated" as const, thread: current }
        rememberIn(db, this.repository.projectDirectory, request, result, now)
        return result
      }
      lifecycleTransition("discussion", current.state, input.state)
      const updated = CodeReviewThreadSchema.parse({
        ...current,
        state: input.state,
        revision: current.revision + 1,
        updatedAt: now,
      })
      db.query(
        `UPDATE code_review_discussion_threads
         SET state=?,revision=?,updated_at=?
         WHERE project_directory=? AND thread_id=? AND revision=?`,
      ).run(
        updated.state,
        updated.revision,
        updated.updatedAt,
        this.repository.projectDirectory,
        updated.id,
        current.revision,
      )
      const result = { status: "updated" as const, thread: updated }
      rememberIn(db, this.repository.projectDirectory, request, result, now)
      return result
    })
  }

  linkCorrection(input: {
    threadID: string
    sessionID: string
    requestID: string
    payload: unknown
    correctionTaskID: string
  }): CodeReviewThread {
    const request: DiscussionRequest = {
      sessionID: input.sessionID,
      requestID: input.requestID,
      operation: "linkCorrection",
      payload: input.payload,
    }
    const now = this.now()
    return this.repository.atomic((db) => {
      const replay = resultIn(db, this.repository.projectDirectory, request)
      if (replay !== undefined) return CodeReviewThreadSchema.parse(replay)
      const row = this.threadRowIn(db, input.threadID)
      if (!row) throw new Error("Review thread is unavailable")
      const current = threadOf(row)
      assertSameGoalCorrection(
        db,
        this.repository.projectDirectory,
        current.taskID,
        input.correctionTaskID,
      )
      if (current.correctionTaskID && current.correctionTaskID !== input.correctionTaskID)
        throw new Error("Review thread is already linked to another correction")
      if (current.correctionTaskID === input.correctionTaskID) {
        rememberIn(db, this.repository.projectDirectory, request, current, now)
        return current
      }
      const linked = CodeReviewThreadSchema.parse({
        ...current,
        correctionTaskID: input.correctionTaskID,
        revision: current.revision + 1,
        updatedAt: now,
      })
      db.query(
        `UPDATE code_review_discussion_threads
         SET correction_task_id=?,revision=?,updated_at=?
         WHERE project_directory=? AND thread_id=? AND revision=?`,
      ).run(
        linked.correctionTaskID,
        linked.revision,
        linked.updatedAt,
        this.repository.projectDirectory,
        linked.id,
        current.revision,
      )
      rememberIn(db, this.repository.projectDirectory, request, linked, now)
      return linked
    })
  }

  private insertCommentIn(
    db: Database,
    threadID: string,
    sessionID: string,
    body: string,
    createdAt: number,
  ): CodeReviewComment {
    const comment = CodeReviewCommentSchema.parse({
      id: this.uuid(),
      threadID,
      body: redactReviewText(body),
      authorSessionID: sessionID,
      createdAt,
    })
    db.query(
      `INSERT INTO code_review_discussion_comments(
         project_directory,comment_id,thread_id,author_session_id,body,created_at
       ) VALUES(?,?,?,?,?,?)`,
    ).run(
      this.repository.projectDirectory,
      comment.id,
      comment.threadID,
      comment.authorSessionID,
      comment.body,
      comment.createdAt,
    )
    return comment
  }
}

function redactAnchor(anchor: CodeReviewAnchor): CodeReviewAnchor {
  return CodeReviewAnchorSchema.parse({
    ...anchor,
    excerpt: redactReviewText(anchor.excerpt),
    ...(anchor.symbol
      ? {
          symbol: {
            ...anchor.symbol,
            id: redactReviewText(anchor.symbol.id),
            name: redactReviewText(anchor.symbol.name),
            ...(anchor.symbol.qualifiedName
              ? { qualifiedName: redactReviewText(anchor.symbol.qualifiedName) }
              : {}),
            kind: redactReviewText(anchor.symbol.kind),
            ...(anchor.symbol.producerVersion
              ? { producerVersion: redactReviewText(anchor.symbol.producerVersion) }
              : {}),
          },
        }
      : {}),
  })
}
