import {
  CodeReviewAnchorLocationSchema,
  CodeReviewCommentSchema,
  CodeReviewDiscussions,
  CodeReviewDraftSchema,
  CodeReviewNavigationSchema,
  CodeReviewThreadSchema,
  CodeReviewThreadUpdateSchema,
  type CodeReviewAnchorLocation,
  type CodeReviewComment,
  type CodeReviewDraft,
  type CodeReviewRange,
  type CodeReviewSymbolIdentity,
  type CodeReviewThread,
} from "../../discussions/contract.ts"
import type { CodeReviewSourceIdentity } from "../../contract.ts"
import {
  codeReviewCommentsRef,
  codeReviewThreadsRef,
} from "../../../streams/sources/code-review-discussions-ref.ts"
import { rpcStreamsTransport } from "../../../streams/gui.ts"
import type { StreamsRpc, StreamsTransport } from "../../../streams/gui.ts"
import { Streams } from "../../../streams/contract.ts"
import { PagedStreamReader } from "../paged-stream.ts"
import type { Columns } from "../../../streams/frame.ts"
import type { SourceRef } from "../../../streams/source.ts"

type CallOptions = { signal: AbortSignal; location: { directory: string } }
type DiscussionsRpc = {
  createThread(input: unknown, options: CallOptions): Promise<unknown>
  getThread(input: unknown, options: CallOptions): Promise<unknown>
  appendComment(input: unknown, options: CallOptions): Promise<unknown>
  setThreadState(input: unknown, options: CallOptions): Promise<unknown>
  prepareDraft(input: unknown, options: CallOptions): Promise<unknown>
  locateThread(input: unknown, options: CallOptions): Promise<unknown>
  linkCorrection(input: unknown, options: CallOptions): Promise<unknown>
}

type FilterOf<T> = T extends SourceRef<infer F, Columns> ? F : never

export type ThreadPageReader = PagedStreamReader<
  FilterOf<typeof codeReviewThreadsRef>,
  typeof codeReviewThreadsRef.columns
>
export type CommentPageReader = PagedStreamReader<
  FilterOf<typeof codeReviewCommentsRef>,
  typeof codeReviewCommentsRef.columns
>

export interface ReviewDiscussionsTransport {
  threads(
    taskID: string,
    comparisonID: string | undefined,
    signal: AbortSignal,
    pageSize?: number,
  ): ThreadPageReader
  comments(threadID: string, signal: AbortSignal, pageSize?: number): CommentPageReader
  createThread(
    input: {
      source: CodeReviewSourceIdentity
      range: CodeReviewRange
      symbol?: CodeReviewSymbolIdentity
      requestID: string
    },
    signal: AbortSignal,
  ): Promise<CodeReviewThread>
  getThread(threadID: string, signal: AbortSignal): Promise<CodeReviewThread>
  appendComment(
    threadID: string,
    body: string,
    requestID: string,
    signal: AbortSignal,
  ): Promise<CodeReviewComment>
  setThreadState(
    threadID: string,
    state: CodeReviewThread["state"],
    expectedRevision: number,
    requestID: string,
    signal: AbortSignal,
  ): Promise<ReturnType<typeof CodeReviewThreadUpdateSchema.parse>>
  prepareDraft(
    threadID: string,
    intent: "ask" | "request-fix",
    signal: AbortSignal,
  ): Promise<CodeReviewDraft>
  locateThread(
    threadID: string,
    targetComparisonID: string,
    signal: AbortSignal,
  ): Promise<CodeReviewAnchorLocation>
  linkCorrection(
    threadID: string,
    correctionTaskID: string,
    requestID: string,
    signal: AbortSignal,
  ): Promise<ReturnType<typeof CodeReviewNavigationSchema.parse>>
}

export function rpcDiscussionTransport(input: {
  client: { rpc(contract: unknown): unknown }
  sessionID: string
  projectDirectory: string
  signal: AbortSignal
}): ReviewDiscussionsTransport {
  const location = { directory: input.projectDirectory }
  const options = (signal: AbortSignal): CallOptions => ({
    signal: AbortSignal.any([signal, input.signal]),
    location,
  })
  const rpc = () => input.client.rpc(CodeReviewDiscussions) as unknown as DiscussionsRpc
  const streams = (signal: AbortSignal): StreamsTransport =>
    rpcStreamsTransport(
      () => input.client.rpc(Streams) as unknown as StreamsRpc,
      AbortSignal.any([signal, input.signal]),
      { location },
    )
  return {
    threads(taskID, comparisonID, signal, pageSize = 50) {
      return new PagedStreamReader(
        streams(signal),
        codeReviewThreadsRef,
        {
          scope: { kind: "session", sessionID: input.sessionID },
          taskID,
          ...(comparisonID ? { comparisonID } : {}),
        },
        "newest",
        pageSize,
        AbortSignal.any([signal, input.signal]),
      )
    },
    comments(threadID, signal, pageSize = 50) {
      return new PagedStreamReader(
        streams(signal),
        codeReviewCommentsRef,
        { scope: { kind: "session", sessionID: input.sessionID }, threadID },
        "newest",
        pageSize,
        AbortSignal.any([signal, input.signal]),
        "comment_id",
      )
    },
    async createThread(request, signal) {
      const thread = CodeReviewThreadSchema.parse(
        await rpc().createThread(
          {
            sessionID: input.sessionID,
            ...request,
          },
          options(signal),
        ),
      )
      signal.throwIfAborted()
      return thread
    },
    async getThread(threadID, signal) {
      const thread = CodeReviewThreadSchema.parse(
        await rpc().getThread({ sessionID: input.sessionID, threadID }, options(signal)),
      )
      signal.throwIfAborted()
      return thread
    },
    async appendComment(threadID, body, requestID, signal) {
      const comment = CodeReviewCommentSchema.parse(
        await rpc().appendComment(
          { sessionID: input.sessionID, threadID, body, requestID },
          options(signal),
        ),
      )
      signal.throwIfAborted()
      return comment
    },
    async setThreadState(threadID, state, expectedRevision, requestID, signal) {
      const result = CodeReviewThreadUpdateSchema.parse(
        await rpc().setThreadState(
          { sessionID: input.sessionID, threadID, state, expectedRevision, requestID },
          options(signal),
        ),
      )
      signal.throwIfAborted()
      return result
    },
    async prepareDraft(threadID, intent, signal) {
      const draft = CodeReviewDraftSchema.parse(
        await rpc().prepareDraft({ sessionID: input.sessionID, threadID, intent }, options(signal)),
      )
      signal.throwIfAborted()
      return draft
    },
    async locateThread(threadID, targetComparisonID, signal) {
      const location = CodeReviewAnchorLocationSchema.parse(
        await rpc().locateThread(
          { sessionID: input.sessionID, threadID, targetComparisonID },
          options(signal),
        ),
      )
      signal.throwIfAborted()
      return location
    },
    async linkCorrection(threadID, correctionTaskID, requestID, signal) {
      const navigation = CodeReviewNavigationSchema.parse(
        await rpc().linkCorrection(
          { sessionID: input.sessionID, threadID, correctionTaskID, requestID },
          options(signal),
        ),
      )
      signal.throwIfAborted()
      return navigation
    },
  }
}

/** Decode stream rows into their strict durable records; the source owns the JSON anchor detail. */
export function threadFromStreamRow(row: Record<string, unknown>): CodeReviewThread {
  const rawAnchor = row.anchor
  let anchor: unknown = rawAnchor
  if (typeof rawAnchor === "string") {
    try {
      anchor = JSON.parse(rawAnchor) as unknown
    } catch {
      throw new Error("Review thread anchor is malformed.")
    }
  }
  const source = (anchor as { source?: { projectID?: unknown } } | null)?.source
  if (typeof source?.projectID !== "string") throw new Error("Review thread anchor has no project.")
  return CodeReviewThreadSchema.parse({
    id: row.thread_id,
    projectID: source.projectID,
    taskID: row.task_id,
    anchor,
    state: row.state,
    revision: row.revision,
    correctionTaskID: row.correction_task_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

export function commentFromStreamRow(row: Record<string, unknown>): CodeReviewComment {
  return CodeReviewCommentSchema.parse({
    id: row.comment_id,
    threadID: row.thread_id,
    body: row.body,
    authorSessionID: row.author_session_id,
    createdAt: row.created_at,
  })
}
