import { defineSource } from "../source.ts"
import {
  CODE_REVIEW_DISCUSSION_SOURCES,
  codeReviewCommentColumns,
  codeReviewCommentDetail,
  codeReviewThreadColumns,
  codeReviewThreadDetail,
  type CodeReviewCommentsFilter,
  type CodeReviewThreadsFilter,
} from "./code-review-discussions-ref.ts"

export const codeReviewThreadsSource = defineSource({
  name: CODE_REVIEW_DISCUSSION_SOURCES.threads,
  table: `(SELECT *,anchor_json AS anchor FROM code_review_discussion_threads)
    AS code_review_discussion_threads`,
  tables: ["code_review_discussion_threads"],
  key: ["thread_id"],
  orders: {
    created: [
      { column: "created_at", direction: "asc" },
      { column: "thread_id", direction: "asc" },
    ],
    newest: [
      { column: "created_at", direction: "desc" },
      { column: "thread_id", direction: "asc" },
    ],
  },
  async authorize(input: CodeReviewThreadsFilter, context) {
    await context.assertRead(input.scope.sessionID)
    const task = context.read?.((db) =>
      db
        .query<{ present: number }, [string, string]>(
          "SELECT 1 AS present FROM tasks WHERE project_directory=? AND id=?",
        )
        .get(context.projectDirectory, input.taskID),
    )
    if (!task) throw new Error("Review task is unavailable in this project")
    return {
      ...input,
      projectDirectory: context.projectDirectory,
    }
  },
  filter(input: CodeReviewThreadsFilter) {
    const clauses = ["project_directory=?", "task_id=?"]
    const params: (string | number | null)[] = [input.projectDirectory, input.taskID]
    if (input.comparisonID !== undefined) {
      clauses.push("comparison_id=?")
      params.push(input.comparisonID)
    }
    return { where: clauses.join(" AND "), params }
  },
  columns: codeReviewThreadColumns,
  detail: codeReviewThreadDetail,
})

export const codeReviewCommentsSource = defineSource({
  name: CODE_REVIEW_DISCUSSION_SOURCES.comments,
  table: "code_review_discussion_comments",
  key: ["comment_id"],
  keepKeyedAnchorAtEdges: true,
  orders: {
    created: [
      { column: "created_at", direction: "asc" },
      { column: "comment_id", direction: "asc" },
    ],
    newest: [
      { column: "created_at", direction: "desc" },
      { column: "comment_id", direction: "desc" },
    ],
  },
  async authorize(input: CodeReviewCommentsFilter, context) {
    await context.assertRead(input.scope.sessionID)
    const found = context.read?.((db) =>
      db
        .query<{ present: number }, [string, string]>(
          `SELECT 1 AS present FROM code_review_discussion_threads
           WHERE project_directory=? AND thread_id=?`,
        )
        .get(context.projectDirectory, input.threadID),
    )
    if (!found) throw new Error("Review thread is unavailable")
    return {
      ...input,
      projectDirectory: context.projectDirectory,
    }
  },
  filter(input: CodeReviewCommentsFilter) {
    return {
      where: "project_directory=? AND thread_id=?",
      params: [input.projectDirectory, input.threadID],
    }
  },
  columns: codeReviewCommentColumns,
  detail: codeReviewCommentDetail,
})
