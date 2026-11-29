import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { timedRpc } from "../../diagnostics/stall-probe.ts"
import type { TaskRepository } from "../../storage.ts"
import type { RunnerStore } from "../../runner/store.ts"
import { authorizeCodeReview } from "../comparisons/rpc.ts"
import { CodeReviewResolver } from "../comparisons/resolver.ts"
import {
  CodeReviewAppendCommentInputSchema,
  CodeReviewAnchorLocationSchema,
  CodeReviewCreateThreadInputSchema,
  CodeReviewDiscussions,
  CodeReviewDraftSchema,
  CodeReviewGetThreadInputSchema,
  CodeReviewLinkCorrectionInputSchema,
  CodeReviewLocateThreadInputSchema,
  CodeReviewNavigationSchema,
  CodeReviewPrepareDraftInputSchema,
  CodeReviewRangeSchema,
  CodeReviewSetThreadStateInputSchema,
  CodeReviewSymbolIdentitySchema,
  CodeReviewThreadUpdateSchema,
  CodeReviewThreadSchema,
  type CodeReviewSymbolIdentity,
} from "./contract.ts"
import { CodeReviewSourceIdentitySchema } from "../contract.ts"
import { createAnchor } from "./anchor.ts"
import { prepareReviewDraft } from "./draft.ts"
import { locateReviewAnchor } from "./relocation.ts"
import { CodeReviewDiscussionStore } from "./store.ts"
import { redactReviewText, safeReviewError } from "./privacy.ts"

type DiscussionContext = Pick<Plugin.Context, "rpc" | "session" | "permission">

function safeSymbol(symbol: CodeReviewSymbolIdentity): CodeReviewSymbolIdentity {
  return CodeReviewSymbolIdentitySchema.parse({
    ...symbol,
    id: redactReviewText(symbol.id),
    name: redactReviewText(symbol.name),
    ...(symbol.qualifiedName ? { qualifiedName: redactReviewText(symbol.qualifiedName) } : {}),
    kind: redactReviewText(symbol.kind),
    ...(symbol.producerVersion
      ? { producerVersion: redactReviewText(symbol.producerVersion) }
      : {}),
  })
}

type PreparedThread = {
  source: ReturnType<typeof CodeReviewSourceIdentitySchema.parse>
  range: ReturnType<typeof CodeReviewRangeSchema.parse>
  symbol?: CodeReviewSymbolIdentity
  comment?: string
}

function prepareThreadInput(
  request: ReturnType<typeof CodeReviewCreateThreadInputSchema.parse>,
  repository: TaskRepository,
  projectID: string,
): PreparedThread {
  const source = CodeReviewSourceIdentitySchema.parse(request.source)
  if (source.projectID !== projectID) throw new Error("Pinned source belongs to another project")
  if (!repository.get(source.taskID)) throw new Error("Review task is unavailable in this project")
  const range = CodeReviewRangeSchema.parse(request.range)
  const symbol = request.symbol ? safeSymbol(request.symbol) : undefined
  const comment = request.comment === undefined ? undefined : redactReviewText(request.comment)
  return {
    source,
    range,
    ...(symbol ? { symbol } : {}),
    ...(comment !== undefined ? { comment } : {}),
  }
}

function threadPayload(input: PreparedThread) {
  const payload = {
    source: input.source,
    range: input.range,
    ...(input.symbol ? { symbol: input.symbol } : {}),
    ...(input.comment !== undefined ? { comment: input.comment } : {}),
  }
  return payload
}

async function createAuthorizedThread(
  request: ReturnType<typeof CodeReviewCreateThreadInputSchema.parse>,
  repository: TaskRepository,
  resolver: CodeReviewResolver,
  projectID: string,
  store: CodeReviewDiscussionStore,
  signal: AbortSignal,
) {
  const prepared = prepareThreadInput(request, repository, projectID)
  const payload = threadPayload(prepared)
  const replay = store.replay({
    sessionID: request.sessionID,
    requestID: request.requestID,
    operation: "createThread" as const,
    payload,
  })
  if (replay !== undefined) return CodeReviewThreadSchema.parse(replay)
  const anchor = await createAnchor(
    resolver,
    {
      source: prepared.source,
      range: prepared.range,
      ...(prepared.symbol ? { symbol: prepared.symbol } : {}),
    },
    crypto.randomUUID(),
    Date.now(),
    signal,
  )
  return store.createThread({
    threadID: crypto.randomUUID(),
    sessionID: request.sessionID,
    requestID: request.requestID,
    payload,
    anchor,
    ...(prepared.comment !== undefined ? { comment: prepared.comment } : {}),
  })
}

/** Authorized project-local durable discussions over immutable comparison sources. */
export function registerCodeReviewDiscussions(
  ctx: DiscussionContext,
  repository: TaskRepository,
  runner: RunnerStore,
  projectID: string,
) {
  return Effect.gen(function* () {
    const store = new CodeReviewDiscussionStore(repository)
    const resolver = new CodeReviewResolver(repository, runner, projectID)
    const authorize = (sessionID: string, signal: AbortSignal) =>
      authorizeCodeReview(ctx, sessionID, projectID, repository.projectDirectory, signal)
    yield* timedRpc(ctx.rpc).register(CodeReviewDiscussions, {
      createThread: (input) =>
        Effect.tryPromise({
          try: async (signal) => {
            const request = CodeReviewCreateThreadInputSchema.parse(input)
            await authorize(request.sessionID, signal)
            return createAuthorizedThread(request, repository, resolver, projectID, store, signal)
          },
          catch: safeReviewError,
        }).pipe(Effect.orDie),
      getThread: (input) =>
        Effect.tryPromise({
          try: async (signal) => {
            const request = CodeReviewGetThreadInputSchema.parse(input)
            await authorize(request.sessionID, signal)
            const thread = store.thread(request.threadID)
            if (!thread) throw new Error("Review thread is unavailable")
            signal.throwIfAborted()
            return thread
          },
          catch: safeReviewError,
        }).pipe(Effect.orDie),
      appendComment: (input) =>
        Effect.tryPromise({
          try: async (signal) => {
            const request = CodeReviewAppendCommentInputSchema.parse(input)
            await authorize(request.sessionID, signal)
            const body = redactReviewText(request.body)
            return store.appendComment({
              threadID: request.threadID,
              sessionID: request.sessionID,
              requestID: request.requestID,
              payload: { threadID: request.threadID, body },
              body,
            })
          },
          catch: safeReviewError,
        }).pipe(Effect.orDie),
      setThreadState: (input) =>
        Effect.tryPromise({
          try: async (signal) => {
            const request = CodeReviewSetThreadStateInputSchema.parse(input)
            await authorize(request.sessionID, signal)
            return CodeReviewThreadUpdateSchema.parse(
              store.setThreadState({
                threadID: request.threadID,
                sessionID: request.sessionID,
                requestID: request.requestID,
                payload: {
                  threadID: request.threadID,
                  state: request.state,
                  expectedRevision: request.expectedRevision,
                },
                state: request.state,
                expectedRevision: request.expectedRevision,
              }),
            )
          },
          catch: safeReviewError,
        }).pipe(Effect.orDie),
      prepareDraft: (input) =>
        Effect.tryPromise({
          try: async (signal) => {
            const request = CodeReviewPrepareDraftInputSchema.parse(input)
            await authorize(request.sessionID, signal)
            const thread = store.thread(request.threadID)
            if (!thread) throw new Error("Review thread is unavailable")
            const draft = await prepareReviewDraft({
              context: ctx,
              repository,
              runner,
              store,
              projectID,
              sessionID: request.sessionID,
              thread,
              intent: request.intent,
            })
            signal.throwIfAborted()
            return CodeReviewDraftSchema.parse(draft)
          },
          catch: safeReviewError,
        }).pipe(Effect.orDie),
      locateThread: (input) =>
        Effect.tryPromise({
          try: async (signal) => {
            const request = CodeReviewLocateThreadInputSchema.parse(input)
            await authorize(request.sessionID, signal)
            const thread = store.thread(request.threadID)
            if (!thread) throw new Error("Review thread is unavailable")
            return CodeReviewAnchorLocationSchema.parse(
              await locateReviewAnchor(resolver, thread, request.targetComparisonID, signal),
            )
          },
          catch: safeReviewError,
        }).pipe(Effect.orDie),
      linkCorrection: (input) =>
        Effect.tryPromise({
          try: async (signal) => {
            const request = CodeReviewLinkCorrectionInputSchema.parse(input)
            await authorize(request.sessionID, signal)
            const thread = store.linkCorrection({
              threadID: request.threadID,
              sessionID: request.sessionID,
              requestID: request.requestID,
              payload: {
                threadID: request.threadID,
                correctionTaskID: request.correctionTaskID,
              },
              correctionTaskID: request.correctionTaskID,
            })
            signal.throwIfAborted()
            return CodeReviewNavigationSchema.parse({
              threadID: thread.id,
              correctionTaskID: thread.correctionTaskID,
              updatedAt: thread.updatedAt,
            })
          },
          catch: safeReviewError,
        }).pipe(Effect.orDie),
    })
  })
}
