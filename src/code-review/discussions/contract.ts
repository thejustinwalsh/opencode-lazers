import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import { TaskReferenceSchema } from "../../task.ts"
import { encodeProjectID } from "../../tasks/links.ts"
import { CodeReviewSourceIdentitySchema } from "../contract.ts"

export const CodeReviewRangeSchema = z
  .strictObject({
    startLine: z.int().positive(),
    endLine: z.int().positive(),
    startCol: z.int().nonnegative(),
    endCol: z.int().nonnegative(),
  })
  .refine(
    (range) =>
      range.endLine > range.startLine ||
      (range.endLine === range.startLine && range.endCol > range.startCol),
  )
export type CodeReviewRange = z.infer<typeof CodeReviewRangeSchema>

export const CodeReviewSymbolIdentitySchema = z.strictObject({
  id: z.string().min(1).max(512),
  name: z.string().min(1).max(512),
  qualifiedName: z.string().min(1).max(2_048).optional(),
  kind: z.string().min(1).max(128),
  startLine: z.int().positive(),
  endLine: z.int().positive(),
  /** Exact full symbol range from a pinned symbol producer, when available. */
  range: CodeReviewRangeSchema.optional(),
  /** Exact declaration text hash; normalized content hashes are not relocation evidence. */
  textHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  producerVersion: z.string().min(1).max(256).optional(),
})
export type CodeReviewSymbolIdentity = z.infer<typeof CodeReviewSymbolIdentitySchema>

export const CodeReviewAnchorSchema = z.strictObject({
  id: z.string().uuid(),
  source: CodeReviewSourceIdentitySchema,
  range: CodeReviewRangeSchema,
  excerpt: z.string().max(2_000_000),
  symbol: CodeReviewSymbolIdentitySchema.optional(),
  createdAt: z.int().nonnegative(),
})
export type CodeReviewAnchor = z.infer<typeof CodeReviewAnchorSchema>

export const CodeReviewThreadSchema = z.strictObject({
  id: z.string().uuid(),
  projectID: z.string().min(1).max(256),
  taskID: z.string().uuid(),
  anchor: CodeReviewAnchorSchema,
  state: z.enum(["open", "resolved"]),
  revision: z.int().positive(),
  correctionTaskID: z.string().uuid().nullable(),
  createdAt: z.int().nonnegative(),
  updatedAt: z.int().nonnegative(),
})
export type CodeReviewThread = z.infer<typeof CodeReviewThreadSchema>

export const CodeReviewCommentSchema = z.strictObject({
  id: z.string().uuid(),
  threadID: z.string().uuid(),
  body: z.string().min(1).max(100_000),
  authorSessionID: z.string().min(1).max(256),
  createdAt: z.int().nonnegative(),
})
export type CodeReviewComment = z.infer<typeof CodeReviewCommentSchema>

export const CodeReviewReferenceSchema = z
  .strictObject({
    kind: z.literal("code-review"),
    threadID: z.string().uuid(),
    comparisonID: z.string().regex(/^[0-9a-f]{64}$/),
    source: CodeReviewSourceIdentitySchema,
    range: CodeReviewRangeSchema,
    taskReference: TaskReferenceSchema,
    href: z.string().min(1).max(2048),
    label: z.string().min(1).max(512),
  })
  .superRefine((reference, ctx) => {
    if (reference.comparisonID !== reference.source.comparisonID)
      ctx.addIssue({
        code: "custom",
        path: ["comparisonID"],
        message: "Review reference comparison must match its pinned source",
      })
    const expectedHref = `.lazers/tasks/${encodeProjectID(reference.source.projectID)}/${reference.taskReference}?review=${reference.threadID}&comparison=${reference.comparisonID}`
    if (reference.href !== expectedHref)
      ctx.addIssue({
        code: "custom",
        path: ["href"],
        message: "Review reference href must use its issued task route",
      })
  })
export type CodeReviewReference = z.infer<typeof CodeReviewReferenceSchema>

const CodeReviewArchitectSessionSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("available"), sessionID: z.string().min(1).max(256) }),
  z.strictObject({
    status: z.literal("unavailable"),
    reason: z.enum(["no-architect", "session-unavailable"]),
  }),
])

export const CodeReviewDraftSchema = z.strictObject({
  session: CodeReviewArchitectSessionSchema,
  reference: CodeReviewReferenceSchema,
  quote: z.string().max(2_000_000),
  note: z.string().min(1).max(10_000),
})
export type CodeReviewDraft = z.infer<typeof CodeReviewDraftSchema>

export const CodeReviewAnchorLocationSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("located"),
    source: CodeReviewSourceIdentitySchema,
    range: CodeReviewRangeSchema,
  }),
  z.strictObject({ status: z.literal("outdated") }),
  z.strictObject({ status: z.literal("ambiguous") }),
  z.strictObject({ status: z.literal("unavailable") }),
])
export type CodeReviewAnchorLocation = z.infer<typeof CodeReviewAnchorLocationSchema>

export const CodeReviewNavigationSchema = z.strictObject({
  threadID: z.string().uuid(),
  correctionTaskID: z.string().uuid().nullable(),
  updatedAt: z.int().nonnegative(),
})

export const CodeReviewThreadUpdateSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("updated"), thread: CodeReviewThreadSchema }),
  z.strictObject({ status: z.literal("conflict"), current: CodeReviewThreadSchema }),
])

export const CodeReviewCreateThreadInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  source: CodeReviewSourceIdentitySchema,
  range: CodeReviewRangeSchema,
  symbol: CodeReviewSymbolIdentitySchema.optional(),
  comment: z.string().min(1).max(100_000).optional(),
  requestID: z.string().min(1).max(256),
})
export const CodeReviewGetThreadInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  threadID: z.string().uuid(),
})
export const CodeReviewAppendCommentInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  threadID: z.string().uuid(),
  body: z.string().min(1).max(100_000),
  requestID: z.string().min(1).max(256),
})
export const CodeReviewSetThreadStateInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  threadID: z.string().uuid(),
  state: z.enum(["open", "resolved"]),
  expectedRevision: z.int().positive(),
  requestID: z.string().min(1).max(256),
})
export const CodeReviewPrepareDraftInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  threadID: z.string().uuid(),
  intent: z.enum(["ask", "request-fix"]),
})
export const CodeReviewLocateThreadInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  threadID: z.string().uuid(),
  targetComparisonID: z.string().regex(/^[0-9a-f]{64}$/),
})
export const CodeReviewLinkCorrectionInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  threadID: z.string().uuid(),
  correctionTaskID: z.string().uuid(),
  requestID: z.string().min(1).max(256),
})

export const CodeReviewDiscussions = Rpc.define({
  id: "lazers.codeReviewDiscussions",
  events: {},
  methods: {
    createThread: {
      input: CodeReviewCreateThreadInputSchema,
      output: CodeReviewThreadSchema,
    },
    getThread: {
      input: CodeReviewGetThreadInputSchema,
      output: CodeReviewThreadSchema,
    },
    appendComment: {
      input: CodeReviewAppendCommentInputSchema,
      output: CodeReviewCommentSchema,
    },
    setThreadState: {
      input: CodeReviewSetThreadStateInputSchema,
      output: CodeReviewThreadUpdateSchema,
    },
    prepareDraft: {
      input: CodeReviewPrepareDraftInputSchema,
      output: CodeReviewDraftSchema,
    },
    locateThread: {
      input: CodeReviewLocateThreadInputSchema,
      output: CodeReviewAnchorLocationSchema,
    },
    linkCorrection: {
      input: CodeReviewLinkCorrectionInputSchema,
      output: CodeReviewNavigationSchema,
    },
  },
})
