import type { Columns } from "../frame.ts"
import { sourceRef, type SourceRef } from "../source.ts"
import type { CodeReviewSide } from "../../code-review/contract.ts"
import type { ReviewFindingsSelection } from "../../code-review/findings/contract.ts"

export const CODE_REVIEW_SOURCES = {
  files: "codeReview.files",
  findings: "codeReview.findings",
} as const

export type CodeReviewFindingsRequest = ReviewFindingsSelection & { sessionID: string }
export const codeReviewFindingsColumns = {
  comparison_id: "text",
  page: "json",
} as const satisfies Columns
export const codeReviewFindingsRef: SourceRef<
  CodeReviewFindingsRequest,
  typeof codeReviewFindingsColumns
> = sourceRef({ name: CODE_REVIEW_SOURCES.findings, columns: codeReviewFindingsColumns })

export type CodeReviewScope = {
  kind: "project" | "session"
  sessionID: string
}

export type CodeReviewFilesFilter = {
  comparisonID: string
  side: CodeReviewSide
  scope: CodeReviewScope
  projectDirectory: string
  changedOnly?: boolean
}

/** Fields a GUI sends; the server supplies `projectDirectory` after authorization. */
type CodeReviewFilesRequest = Omit<CodeReviewFilesFilter, "projectDirectory">

export const codeReviewFileColumns = {
  comparison_id: "text",
  side: "text",
  path: "text",
  mode: "text",
  object_id: "text",
  size: "int",
  kind: "text",
  status: "text",
  changed: "bool",
  hunks: "json",
  attribution_task_ids: "json",
} as const satisfies Columns

export const codeReviewFilesRef: SourceRef<CodeReviewFilesRequest, typeof codeReviewFileColumns> =
  sourceRef({
    name: CODE_REVIEW_SOURCES.files,
    columns: codeReviewFileColumns,
  })
