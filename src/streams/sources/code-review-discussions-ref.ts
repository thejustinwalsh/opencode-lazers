import type { Columns } from "../frame.ts"
import { sourceRef, type SourceRef } from "../source.ts"

export const CODE_REVIEW_DISCUSSION_SOURCES = {
  threads: "codeReview.threads",
  comments: "codeReview.comments",
} as const

type CodeReviewDiscussionScope = {
  kind: "project" | "session"
  sessionID: string
}

type AuthorizedDiscussionFilter = {
  scope: CodeReviewDiscussionScope
  projectDirectory: string
}

/** GUI filters omit projectDirectory; the authorized server supplies its own canonical project. */
type CodeReviewThreadsRequest = {
  scope: CodeReviewDiscussionScope
  taskID: string
  comparisonID?: string
}
export type CodeReviewThreadsFilter = AuthorizedDiscussionFilter & {
  taskID: string
  comparisonID?: string
}

type CodeReviewCommentsRequest = {
  scope: CodeReviewDiscussionScope
  threadID: string
}
export type CodeReviewCommentsFilter = AuthorizedDiscussionFilter & { threadID: string }

export const codeReviewThreadColumns = {
  thread_id: "text",
  task_id: "text",
  comparison_id: "text",
  state: "text",
  revision: "int",
  correction_task_id: "text",
  created_at: "int",
  updated_at: "int",
} as const satisfies Columns

export const codeReviewThreadDetail = { anchor: "json" } as const satisfies Columns

export const codeReviewCommentColumns = {
  comment_id: "text",
  thread_id: "text",
  author_session_id: "text",
  created_at: "int",
} as const satisfies Columns

export const codeReviewCommentDetail = { body: "text" } as const satisfies Columns

export const codeReviewThreadsRef: SourceRef<
  CodeReviewThreadsRequest,
  typeof codeReviewThreadColumns
> = sourceRef({
  name: CODE_REVIEW_DISCUSSION_SOURCES.threads,
  columns: codeReviewThreadColumns,
  detail: codeReviewThreadDetail,
})

export const codeReviewCommentsRef: SourceRef<
  CodeReviewCommentsRequest,
  typeof codeReviewCommentColumns
> = sourceRef({
  name: CODE_REVIEW_DISCUSSION_SOURCES.comments,
  columns: codeReviewCommentColumns,
  detail: codeReviewCommentDetail,
})
