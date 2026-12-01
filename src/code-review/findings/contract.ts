import { z } from "zod"
import { CodeReviewSourceIdentitySchema } from "../source-contract.ts"

const comparisonID = z.string().regex(/^[0-9a-f]{64}$/)
const identifier = z.string().min(1).max(128)
const line = z.int().positive()
const range = z
  .strictObject({ startLine: line, endLine: line })
  .refine((range) => range.startLine <= range.endLine)

const FindingLocationSchema = z.strictObject({
  source: CodeReviewSourceIdentitySchema,
  range: range.nullable(),
  taskIDs: z.array(z.uuid()),
})
export type FindingLocation = z.infer<typeof FindingLocationSchema>

export const ReviewFindingSchema = z.strictObject({
  id: comparisonID,
  provider: identifier,
  version: identifier,
  rule: identifier,
  provenance: z.enum(["measurement", "heuristic", "recorded-audit", "syntax"]),
  severity: z.enum(["info", "warning", "error", "unknown"]),
  summary: z.string().min(1).max(320),
  location: FindingLocationSchema,
  related: z.array(FindingLocationSchema).max(16),
  attributionTaskIDs: z.array(z.uuid()).optional(),
  auditAttribution: z.enum(["introduced", "worsened", "inherited"]).optional(),
})
export type ReviewFinding = z.infer<typeof ReviewFindingSchema>

const FindingProviderStateSchema = z.strictObject({
  provider: identifier,
  version: identifier,
  state: z.enum(["pending", "complete", "partial", "unavailable"]),
  reason: identifier.nullable(),
})
export type FindingProviderState = z.infer<typeof FindingProviderStateSchema>

export const ReviewFindingsSelectionSchema = z.strictObject({
  comparisonID,
  provider: identifier.optional(),
  limit: z.int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(256).optional(),
})
export type ReviewFindingsSelection = z.infer<typeof ReviewFindingsSelectionSchema>

export const ReviewFindingsInputSchema = ReviewFindingsSelectionSchema.extend({
  sessionID: z.string().min(1).max(256),
})

export const ReviewFindingsPageSchema = z.strictObject({
  comparisonID,
  providers: z.array(FindingProviderStateSchema).max(32),
  findings: z.array(ReviewFindingSchema).max(100),
  nextCursor: z.string().min(1).max(256).nullable(),
})
export type ReviewFindingsPage = z.infer<typeof ReviewFindingsPageSchema>
