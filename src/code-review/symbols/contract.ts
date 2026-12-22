import { z } from "zod"
import {
  CodeReviewRelativePathSchema,
  CodeReviewSideSchema,
  CodeReviewSourceIdentitySchema,
} from "../source-contract.ts"

const Hash = z.string().regex(/^[0-9a-f]{64}$/)
const CodeReviewRangeSchema = z
  .strictObject({
    startLine: z.number().int().positive(),
    startCol: z.number().int().nonnegative(),
    endLine: z.number().int().positive(),
    endCol: z.number().int().nonnegative(),
  })
  .refine(
    ({ startLine, startCol, endLine, endCol }) =>
      endLine > startLine || (endLine === startLine && endCol >= startCol),
  )
export type CodeReviewRange = z.infer<typeof CodeReviewRangeSchema>

export const CodeReviewSymbolSchema = z.strictObject({
  id: Hash,
  name: z.string().min(1).max(160),
  qualifiedName: z.string().min(1).max(512),
  kind: z.enum([
    "function",
    "method",
    "class",
    "type",
    "const",
    "module",
    "impl",
    "trait",
    "export",
  ]),
  range: CodeReviewRangeSchema,
  signature: z.string().max(4000).nullable(),
  parent: Hash.nullable(),
  contentHash: Hash,
  textHash: Hash,
})
export type CodeReviewSymbol = z.infer<typeof CodeReviewSymbolSchema>

const CodeReviewSymbolStateSchema = z.enum(["parsed", "syntax-error", "no-grammar", "unavailable"])

export const CodeReviewSymbolsInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  source: CodeReviewSourceIdentitySchema,
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().max(2048).optional(),
})
export type CodeReviewSymbolsInput = z.infer<typeof CodeReviewSymbolsInputSchema>

export const CodeReviewSymbolPageSchema = z.strictObject({
  source: CodeReviewSourceIdentitySchema,
  producerVersion: z.string().min(1).max(256),
  indexID: Hash,
  state: CodeReviewSymbolStateSchema,
  symbols: z.array(CodeReviewSymbolSchema).max(100),
  nextCursor: z.string().max(2048).nullable(),
})
export type CodeReviewSymbolPage = z.infer<typeof CodeReviewSymbolPageSchema>

const CodeReviewSymbolEvidenceSchema = z.strictObject({
  id: Hash,
  name: z.string().min(1).max(160),
  qualifiedName: z.string().min(1).max(512),
  kind: CodeReviewSymbolSchema.shape.kind,
  // Optional for indexes written before semantic evidence was introduced.
  // New producer output always includes the safe signature when available.
  signature: z.string().max(4000).nullable().optional(),
  edits: z.array(z.tuple([z.int().min(0).max(4000), z.int().positive().max(4000)])).optional(),
  contentHash: Hash,
  textHash: Hash,
})
export const CodeReviewSectionSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("symbol"),
    id: Hash,
    name: z.string().min(1).max(160),
    symbolKind: CodeReviewSymbolSchema.shape.kind,
    change: z.enum(["sig", "body", "new", "removed", "moved", "renamed", "format"]),
    identity: Hash,
    basePath: z.string().min(1).max(4096).nullable(),
    headPath: z.string().min(1).max(4096).nullable(),
    baseRange: CodeReviewRangeSchema.nullable(),
    headRange: CodeReviewRangeSchema.nullable(),
    baseSymbol: CodeReviewSymbolEvidenceSchema.nullable(),
    headSymbol: CodeReviewSymbolEvidenceSchema.nullable(),
    identical: z.boolean(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal("outside"),
    id: Hash,
    basePath: z.string().min(1).max(4096).nullable(),
    headPath: z.string().min(1).max(4096).nullable(),
    baseRange: CodeReviewRangeSchema.nullable(),
    headRange: CodeReviewRangeSchema.nullable(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
  }),
])
export type CodeReviewSection = z.infer<typeof CodeReviewSectionSchema>

export const CodeReviewSectionsInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  comparisonID: Hash,
  path: CodeReviewRelativePathSchema,
  previousPath: CodeReviewRelativePathSchema.optional(),
  baseSide: CodeReviewSideSchema.optional(),
  headSide: CodeReviewSideSchema.optional(),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().max(2048).optional(),
})
export type CodeReviewSectionsInput = z.infer<typeof CodeReviewSectionsInputSchema>

export const CodeReviewSectionPageSchema = z.strictObject({
  comparison: z.strictObject({
    version: z.number().int().positive(),
    comparisonID: Hash,
    projectID: z.string().min(1).max(256),
    taskID: z.uuid(),
    planID: z.uuid().nullable(),
    attemptID: z.uuid().nullable(),
    mode: z.enum(["task", "attempt", "since", "live", "plan"]),
    baseRevision: z.string().nullable(),
    headRevision: z.string().nullable(),
    snapshotID: Hash.nullable(),
    capturedAt: z.number().int().nonnegative().nullable(),
    attribution: z.enum(["committed", "assigned-workspace", "shared-workspace-unowned"]),
  }),
  sourceID: Hash,
  sectionsID: Hash,
  producerVersion: z.string().min(1).max(256),
  state: z.enum(["ready", "fallback", "unavailable"]),
  sections: z.array(CodeReviewSectionSchema).max(100),
  nextCursor: z.string().max(2048).nullable(),
})
export type CodeReviewSectionPage = z.infer<typeof CodeReviewSectionPageSchema>
