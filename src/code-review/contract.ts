import { CallerGraphSchema } from "./caller-contract.ts"
import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import { ReviewFindingsInputSchema, ReviewFindingsPageSchema } from "./findings/contract.ts"
import { StructuralDiffSchema } from "./structural/contract.ts"
import {
  CODE_REVIEW_CONTRACT_VERSION,
  CodeReviewModeSchema,
  CodeReviewRelativePathSchema,
  CodeReviewRevisionSchema,
  CodeReviewSideSchema,
  CodeReviewSourceIdentitySchema,
  type CodeReviewMode,
} from "./source-contract.ts"
import {
  CodeReviewSectionsInputSchema,
  CodeReviewSectionPageSchema,
  CodeReviewSymbolsInputSchema,
  CodeReviewSymbolPageSchema,
} from "./symbols/contract.ts"

export {
  CODE_REVIEW_CONTRACT_VERSION,
  CodeReviewSourceIdentitySchema,
  type CodeReviewMode,
  type CodeReviewSide,
  type CodeReviewSourceIdentity,
} from "./source-contract.ts"
export {
  CodeReviewSectionSchema,
  CodeReviewSectionPageSchema,
  CodeReviewSectionsInputSchema,
  CodeReviewSymbolSchema,
  CodeReviewSymbolsInputSchema,
  CodeReviewSymbolPageSchema,
  type CodeReviewSection,
  type CodeReviewSectionPage,
  type CodeReviewSectionsInput,
  type CodeReviewSymbol,
  type CodeReviewSymbolsInput,
  type CodeReviewSymbolPage,
} from "./symbols/contract.ts"

const CodeReviewHunkSchema = z.strictObject({
  baseStart: z.int().nonnegative(),
  baseEnd: z.int().nonnegative(),
  headStart: z.int().nonnegative(),
  headEnd: z.int().nonnegative(),
})
export type CodeReviewHunk = z.infer<typeof CodeReviewHunkSchema>

const CodeReviewFileStatusSchema = z.enum([
  "unchanged",
  "added",
  "deleted",
  "modified",
  "conflicted",
])
export type CodeReviewFileStatus = z.infer<typeof CodeReviewFileStatusSchema>

const CodeReviewFileKindSchema = z.enum([
  "text",
  "binary",
  "symlink",
  "submodule",
  "absent",
  "unknown",
])
export type CodeReviewFileKind = z.infer<typeof CodeReviewFileKindSchema>

export const CodeReviewFilesInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  comparisonID: z.string().regex(/^[0-9a-f]{64}$/),
  side: CodeReviewSideSchema,
  changedOnly: z.boolean().optional(),
  /** Resolve one exact path without requiring the caller to page through the inventory. */
  path: CodeReviewRelativePathSchema.optional(),
  afterPath: CodeReviewRelativePathSchema.optional(),
  limit: z.int().min(1).max(100).optional(),
})
const CodeReviewFileRowSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  side: CodeReviewSideSchema,
  objectID: z.string().nullable(),
  size: z.int().nonnegative().nullable(),
  kind: CodeReviewFileKindSchema,
  status: CodeReviewFileStatusSchema,
  changed: z.boolean(),
  hunks: z.array(CodeReviewHunkSchema).max(500),
  attributionTaskIDs: z.array(z.string()).max(100),
})
export const CodeReviewFilesOutputSchema = z.strictObject({
  comparisonID: z.string().regex(/^[0-9a-f]{64}$/),
  side: CodeReviewSideSchema,
  files: z.array(CodeReviewFileRowSchema).max(100),
  truncated: z.boolean(),
  nextPath: CodeReviewRelativePathSchema.nullable(),
})
export type CodeReviewFilesInput = z.infer<typeof CodeReviewFilesInputSchema>
export type CodeReviewFilesOutput = z.infer<typeof CodeReviewFilesOutputSchema>

const CodeReviewAttributionSchema = z.enum([
  "committed",
  "assigned-workspace",
  "shared-workspace-unowned",
])

const CodeReviewComparisonIdentitySchema = z.strictObject({
  version: z.literal(CODE_REVIEW_CONTRACT_VERSION),
  comparisonID: z.string().regex(/^[0-9a-f]{64}$/),
  projectID: z.string().min(1).max(256),
  taskID: z.uuid(),
  planID: z.uuid().nullable(),
  attemptID: z.uuid().nullable(),
  mode: CodeReviewModeSchema,
  baseRevision: CodeReviewRevisionSchema.nullable(),
  headRevision: CodeReviewRevisionSchema.nullable(),
  snapshotID: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  capturedAt: z.int().nonnegative().nullable(),
  attribution: CodeReviewAttributionSchema,
})
export type CodeReviewComparisonIdentity = z.infer<typeof CodeReviewComparisonIdentitySchema>

export const CodeReviewComparisonSchema = z.strictObject({
  identity: CodeReviewComparisonIdentitySchema,
  available: z.boolean(),
  unavailableReason: z.string().max(1000).nullable(),
  fileCount: z.int().nonnegative(),
  changedCount: z.int().nonnegative(),
  sides: z.array(CodeReviewSideSchema),
  sourceName: z.literal("codeReview.files"),
  taskReference: z.string().max(64),
  taskTitle: z.string().max(120),
  planContext: z
    .strictObject({
      taskIDs: z.array(z.uuid()),
      dependencies: z.array(z.strictObject({ prerequisite: z.uuid(), successor: z.uuid() })),
      taskFiles: z.record(z.string(), z.array(z.string())),
    })
    .nullable(),
})
export type CodeReviewComparison = z.infer<typeof CodeReviewComparisonSchema>

const CodeReviewResolveInputShape = z.strictObject({
  sessionID: z.string().min(1).max(256),
  taskID: z.uuid(),
  mode: CodeReviewModeSchema,
  planID: z.uuid().optional(),
  attemptID: z.uuid().optional(),
  baseAttemptID: z.uuid().optional(),
  headAttemptID: z.uuid().optional(),
  baseComparisonID: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  headComparisonID: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  /** Reopen one exact comparison already retained by this project. */
  comparisonID: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
})
type CodeReviewResolveInputShape = z.infer<typeof CodeReviewResolveInputShape>

export const CodeReviewResolveInputSchema = CodeReviewResolveInputShape.superRefine(
  validateCodeReviewResolveInput,
)

function validateCodeReviewResolveInput(input: CodeReviewResolveInputShape, ctx: z.RefinementCtx) {
  if (input.headComparisonID !== undefined && input.mode !== "since")
    resolveIssue(ctx, "headComparisonID", "headComparisonID is only valid for since comparisons")
  if (input.comparisonID !== undefined) {
    validateExactComparisonInput(input, ctx)
    return
  }
  validateModeInput(input, ctx)
}

function validateExactComparisonInput(input: CodeReviewResolveInputShape, ctx: z.RefinementCtx) {
  const hasOtherSelection =
    input.planID !== undefined ||
    input.attemptID !== undefined ||
    input.baseAttemptID !== undefined ||
    input.headAttemptID !== undefined ||
    input.baseComparisonID !== undefined ||
    input.headComparisonID !== undefined
  if (hasOtherSelection)
    resolveIssue(
      ctx,
      "comparisonID",
      "An exact comparison cannot be combined with another selection",
    )
}

function validateModeInput(input: CodeReviewResolveInputShape, ctx: z.RefinementCtx) {
  if (input.mode === "attempt" && input.attemptID === undefined)
    resolveIssue(ctx, "attemptID", "attemptID is required for attempt comparisons")
  if (input.mode === "since") validateSinceInput(input, ctx)
  if (input.mode === "plan" && input.planID === undefined)
    resolveIssue(ctx, "planID", "planID is required for plan comparisons")
}

function validateSinceInput(input: CodeReviewResolveInputShape, ctx: z.RefinementCtx) {
  if (!hasSinceSelection(input))
    resolveIssue(
      ctx,
      "baseComparisonID",
      "Since review needs an attempt pair with headAttemptID, a comparison baseline and attempt, or a comparison pair",
    )
  if (hasMultipleSinceBaselines(input))
    resolveIssue(ctx, "baseComparisonID", "Provide one since-review baseline form")
  if (hasInvalidComparisonHead(input))
    resolveIssue(ctx, "headComparisonID", "A head comparison requires a comparison baseline")
}

function hasSinceSelection(input: CodeReviewResolveInputShape) {
  return attemptSincePair(input) || reviewedAttemptPair(input) || comparisonSincePair(input)
}

function attemptSincePair(input: CodeReviewResolveInputShape) {
  return input.baseAttemptID !== undefined && input.headAttemptID !== undefined
}

function reviewedAttemptPair(input: CodeReviewResolveInputShape) {
  return (
    input.baseComparisonID !== undefined &&
    input.headAttemptID !== undefined &&
    input.headComparisonID === undefined
  )
}

function comparisonSincePair(input: CodeReviewResolveInputShape) {
  return (
    input.baseComparisonID !== undefined &&
    input.headComparisonID !== undefined &&
    input.headAttemptID === undefined &&
    input.baseAttemptID === undefined
  )
}

function hasMultipleSinceBaselines(input: CodeReviewResolveInputShape) {
  return input.baseAttemptID !== undefined && input.baseComparisonID !== undefined
}

function hasInvalidComparisonHead(input: CodeReviewResolveInputShape) {
  return (
    input.headComparisonID !== undefined &&
    (input.baseComparisonID === undefined ||
      input.baseAttemptID !== undefined ||
      input.headAttemptID !== undefined)
  )
}

function resolveIssue(ctx: z.RefinementCtx, field: string, message: string) {
  ctx.addIssue({ code: "custom", path: [field], message })
}
export type CodeReviewResolveInput = Omit<z.infer<typeof CodeReviewResolveInputSchema>, "mode"> & {
  mode: CodeReviewMode
}

const CodeReviewHistoryCursorSchema = z.strictObject({
  startedAt: z.int().nonnegative(),
  attemptNumber: z.int().positive(),
  attemptID: z.uuid(),
})

export const CodeReviewHistoryInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  taskID: z.uuid(),
  limit: z.int().min(1).max(200).optional(),
  cursor: CodeReviewHistoryCursorSchema.optional(),
})
export type CodeReviewHistoryInput = z.infer<typeof CodeReviewHistoryInputSchema>

const CodeReviewHistorySchema = z.strictObject({
  taskID: z.uuid(),
  revisions: z.array(
    z.strictObject({
      planID: z.uuid(),
      attemptID: z.uuid(),
      attemptNumber: z.int().positive(),
      state: z.string().min(1),
      baseRevision: CodeReviewRevisionSchema,
      artifactRevision: CodeReviewRevisionSchema.nullable(),
      startedAt: z.int().nonnegative(),
    }),
  ),
  nextCursor: CodeReviewHistoryCursorSchema.nullable(),
})
export type CodeReviewHistory = z.infer<typeof CodeReviewHistorySchema>

export const CodeReviewSourceShapeInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  source: CodeReviewSourceIdentitySchema,
})
export type CodeReviewSourceShapeInput = z.infer<typeof CodeReviewSourceShapeInputSchema>

const CodeReviewSourceShapeSchema = z.strictObject({
  source: CodeReviewSourceIdentitySchema,
  exists: z.boolean(),
  kind: CodeReviewFileKindSchema,
  size: z.int().nonnegative().nullable(),
  lineCount: z.int().nonnegative().nullable(),
  status: CodeReviewFileStatusSchema,
  changed: z.boolean(),
  hunks: z.array(CodeReviewHunkSchema),
  attributionTaskIDs: z.array(z.uuid()),
})
export type CodeReviewSourceShape = z.infer<typeof CodeReviewSourceShapeSchema>

export const CodeReviewSourceWindowInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  source: CodeReviewSourceIdentitySchema,
  startLine: z.int().positive(),
  endLine: z.int().positive(),
})

const CodeReviewSourceWindowSchema = z.strictObject({
  source: CodeReviewSourceIdentitySchema,
  startLine: z.int().positive(),
  endLine: z.int().positive(),
  lineCount: z.int().nonnegative(),
  text: z.string(),
})
export type CodeReviewSourceWindow = z.infer<typeof CodeReviewSourceWindowSchema>
export type CodeReviewSourceWindowInput = z.infer<typeof CodeReviewSourceWindowInputSchema>

export const CodeReviewStructuralInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  comparisonID: z.string().regex(/^[0-9a-f]{64}$/),
  path: CodeReviewRelativePathSchema,
  previousPath: CodeReviewRelativePathSchema.optional(),
  baseSide: CodeReviewSideSchema.optional(),
  headSide: CodeReviewSideSchema.optional(),
})
export type CodeReviewStructuralInput = z.infer<typeof CodeReviewStructuralInputSchema>

export const CodeReviewStructuralResultSchema = z.strictObject({
  comparison: CodeReviewComparisonIdentitySchema,
  sourceID: z.string().regex(/^[0-9a-f]{64}$/),
  baseSource: CodeReviewSourceIdentitySchema.nullable(),
  headSource: CodeReviewSourceIdentitySchema.nullable(),
  status: z.enum(["ready", "unavailable"]),
  diff: StructuralDiffSchema.nullable(),
  reason: z
    .enum(["binary", "confidential", "unsupported-kind", "source-unavailable", "both-absent"])
    .nullable(),
})
export type CodeReviewStructuralResult = z.infer<typeof CodeReviewStructuralResultSchema>

export const CodeReviewMarkReviewedInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  comparisonID: z.string().regex(/^[0-9a-f]{64}$/),
  requestID: z.string().min(1).max(256),
})
export type CodeReviewMarkReviewedInput = z.infer<typeof CodeReviewMarkReviewedInputSchema>

const CodeReviewReviewedCursorSchema = z.strictObject({
  reviewedAt: z.int().nonnegative(),
  baselineID: z.string().regex(/^[0-9a-f]{64}$/),
})

export const CodeReviewReviewedInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  taskID: z.uuid(),
  limit: z.int().min(1).max(100).optional(),
  cursor: CodeReviewReviewedCursorSchema.optional(),
})
export type CodeReviewReviewedInput = z.infer<typeof CodeReviewReviewedInputSchema>

export const CodeReviewReviewedBaselineSchema = z
  .strictObject({
    baselineID: z.string().regex(/^[0-9a-f]{64}$/),
    projectID: z.string().min(1).max(256),
    taskID: z.uuid(),
    comparisonID: z.string().regex(/^[0-9a-f]{64}$/),
    identity: CodeReviewComparisonIdentitySchema,
    reviewedAt: z.int().nonnegative(),
  })
  .refine((baseline) => baseline.comparisonID === baseline.identity.comparisonID)
export type CodeReviewReviewedBaseline = z.infer<typeof CodeReviewReviewedBaselineSchema>

export const CodeReviewReviewedPageSchema = z.strictObject({
  taskID: z.uuid(),
  baselines: z.array(CodeReviewReviewedBaselineSchema),
  nextCursor: CodeReviewReviewedCursorSchema.nullable(),
})
export type CodeReviewReviewedPage = z.infer<typeof CodeReviewReviewedPageSchema>

/** Bounded semantic declaration read for the Rune impact panel. Inline structural marks are opt-in. */
export const CodeReviewSemanticInputSchema = z.strictObject({
  highlightSignatures: z.boolean().optional(),
  side: z.enum(["head", "staged", "unstaged", "untracked"]).optional(),
  sessionID: z.string().min(1).max(256),
  comparisonID: z.string().regex(/^[0-9a-f]{64}$/),
  limit: z.int().min(1).max(100).optional(),
  cursor: z.string().max(2048).optional(),
})
export type CodeReviewSemanticInput = z.infer<typeof CodeReviewSemanticInputSchema>

/** Named alias for the semantic impact panel; the page contract is shared with symbol sections. */
export const CodeReviewSemanticPageSchema = CodeReviewSectionPageSchema.extend({
  analyzedFiles: z.number().int().nonnegative(),
  changedFiles: z.number().int().nonnegative(),
  graph: CallerGraphSchema,
})
export type CodeReviewSemanticPage = z.infer<typeof CodeReviewSemanticPageSchema>

export const CodeReview = Rpc.define({
  id: "lazers.codeReview",
  events: {},
  methods: {
    findings: {
      input: ReviewFindingsInputSchema,
      output: ReviewFindingsPageSchema,
    },
    resolve: {
      input: CodeReviewResolveInputSchema,
      output: CodeReviewComparisonSchema,
    },
    files: {
      input: CodeReviewFilesInputSchema,
      output: CodeReviewFilesOutputSchema,
    },
    history: {
      input: CodeReviewHistoryInputSchema,
      output: CodeReviewHistorySchema,
    },
    shape: {
      input: CodeReviewSourceShapeInputSchema,
      output: CodeReviewSourceShapeSchema,
    },
    source: {
      input: CodeReviewSourceWindowInputSchema,
      output: CodeReviewSourceWindowSchema,
    },
    structural: {
      input: CodeReviewStructuralInputSchema,
      output: CodeReviewStructuralResultSchema,
    },
    markReviewed: {
      input: CodeReviewMarkReviewedInputSchema,
      output: CodeReviewReviewedBaselineSchema,
    },
    reviewed: {
      input: CodeReviewReviewedInputSchema,
      output: CodeReviewReviewedPageSchema,
    },
    symbols: {
      input: CodeReviewSymbolsInputSchema,
      output: CodeReviewSymbolPageSchema,
    },
    sections: {
      input: CodeReviewSectionsInputSchema,
      output: CodeReviewSectionPageSchema,
    },
    semantic: {
      input: CodeReviewSemanticInputSchema,
      output: CodeReviewSemanticPageSchema,
    },
  },
})
