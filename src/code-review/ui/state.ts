import { Store } from "@opencode/plugin/gui/main"
import { Schema } from "effect"
import type { ReviewRequest } from "./model/anchor.ts"

const Mode = Schema.Literals(["task", "attempt", "since", "live", "plan"])
const Side = Schema.Literals(["base", "head", "staged", "unstaged", "untracked"])
const Request = Schema.Struct({
  mode: Mode,
  attemptID: Schema.optional(Schema.String),
  baseAttemptID: Schema.optional(Schema.String),
  headAttemptID: Schema.optional(Schema.String),
  baseComparisonID: Schema.optional(Schema.String),
  headComparisonID: Schema.optional(Schema.String),
  comparisonID: Schema.optional(Schema.String),
  planID: Schema.optional(Schema.String),
})

/** A navigation into Review: a task, a comparison and optionally a file and lines to show. */
const Target = Schema.Struct({
  requestID: Schema.String,
  path: Schema.optional(Schema.String),
  side: Schema.optional(Side),
  startLine: Schema.optional(Schema.Number),
  endLine: Schema.optional(Schema.Number),
  startChar: Schema.optional(Schema.Number),
  endChar: Schema.optional(Schema.Number),
  comparisonID: Schema.optional(Schema.String),
  /** A source link is immutable context; unbound in-app path hints may follow a selected attempt. */
  pinned: Schema.optional(Schema.Boolean),
})

const View = Schema.Struct({
  taskID: Schema.NullOr(Schema.String),
  reference: Schema.optional(Schema.String),
  request: Request,
  /** A navigation not yet applied to the view. */
  target: Schema.optional(Schema.NullOr(Target)),
  integrationID: Schema.optional(Schema.String),
  discussionThreadID: Schema.optional(Schema.String),
  /** The file at the top of the code when the reader left. */
  topPath: Schema.optional(Schema.String),
  /** Session-local, exact revision marks; independent of reviewed comparisons. */
  readSectionPins: Schema.optional(Schema.String),
  reading: Schema.optional(
    Schema.Struct({
      comparisonID: Schema.String,
      requestKey: Schema.String,
      itemID: Schema.String,
      line: Schema.Number,
      side: Schema.Literals(["additions", "deletions"]),
      offset: Schema.Number,
    }),
  ),
  /** Paired panes: by width, always, or never. */
  layout: Schema.optional(Schema.Literals(["auto", "split", "unified"])),
  wrap: Schema.optional(Schema.Boolean),
  /** The file list is expanded. */
  files: Schema.optional(Schema.Boolean),
  open: Schema.optional(Schema.Boolean),
  size: Schema.optional(Schema.Number),
})
export type ReviewView = typeof View.Type
export type ReviewNavigation = typeof Target.Type

export const initialReviewView: ReviewView = { taskID: null, request: { mode: "task" } }

export const reviewStores = {
  reviewView: Store.session(Schema.Struct({ projects: Schema.Record(Schema.String, View) }), {
    projects: {},
  }),
}

/** What opens Review on a task, from Tasks, Trajectory, Radar or a link. */
export type ReviewOpenRequest = {
  projectDirectory: string
  taskID: string
  reference?: string
  request?: ReviewRequest
  path?: string
  side?: ReviewNavigation["side"]
  startLine?: number
  endLine?: number
  comparisonID?: string
  threadID?: string
  /** Mark imported review links as immutable, including older links without a comparison id. */
  pinned?: boolean
}

/** The view after a navigation: the task and comparison change; layout preferences stay. */
export function navigate(view: ReviewView, open: ReviewOpenRequest): ReviewView {
  const sameTask = view.taskID === open.taskID
  const request = open.request ?? (sameTask ? view.request : { mode: "task" as const })
  const target: ReviewNavigation = {
    requestID: crypto.randomUUID(),
    ...(open.path ? { path: open.path } : {}),
    ...(open.side ? { side: open.side } : {}),
    ...(open.startLine ? { startLine: open.startLine } : {}),
    ...(open.endLine ? { endLine: open.endLine } : {}),
    ...(open.comparisonID ? { comparisonID: open.comparisonID } : {}),
    ...(open.pinned || open.comparisonID ? { pinned: true } : {}),
  }
  const { reference: _reference, topPath: _topPath, reading: _reading, ...kept } = view
  const next: ReviewView = {
    ...(sameTask ? view : kept),
    taskID: open.taskID,
    request,
    integrationID: undefined,
    ...(open.threadID ? { discussionThreadID: open.threadID } : {}),
    target,
    ...(open.reference ? { reference: open.reference } : {}),
  }
  return next
}
