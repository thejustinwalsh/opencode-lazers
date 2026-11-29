import { z } from "zod"
import { ModelPolicy } from "../schema.ts"

const Commit = z.string().regex(/^[a-f0-9]{40,64}$/i)
const CheckID = z.string().min(1).max(240)

export const IntegrationReviewCheckSchema = z.strictObject({
  id: CheckID,
  scope: z.enum(["task", "combined"]),
  taskID: z.uuid().nullable(),
  command: z.string().min(1).max(8000),
})
export type IntegrationReviewCheck = z.infer<typeof IntegrationReviewCheckSchema>

export const IntegrationReviewReportSchema = z.strictObject({
  schema: z.literal("lazers-integration-review-report/v1"),
  reviewID: z.uuid(),
  candidate: z.strictObject({
    head: Commit,
    stagedHead: Commit,
    targetBaselineHead: Commit,
    artifact: Commit,
    targetID: z.uuid().nullable(),
    targetBranch: z.string().min(1).max(240),
    taskIDs: z.array(z.uuid()).max(100),
    participants: z
      .array(
        z.strictObject({
          taskID: z.uuid(),
          attemptID: z.uuid(),
          artifact: Commit,
          baseCommit: Commit,
        }),
      )
      .max(100),
  }),
  findings: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(160),
        severity: z.enum(["critical", "high", "medium", "low", "informational"]),
        summary: z.string().min(1).max(4000),
        path: z.string().max(1000).optional(),
        disposition: z.enum(["fixed", "open"]),
      }),
    )
    .max(500),
  fixes: z
    .array(
      z.strictObject({
        commit: Commit,
        summary: z.string().min(1).max(4000),
        findingIDs: z.array(z.string().min(1).max(160)).max(500),
        paths: z.array(z.string().min(1).max(1000)).min(1).max(500),
      }),
    )
    .max(200),
  coverage: z.strictObject({
    selected: z.array(CheckID).max(500),
    omitted: z
      .array(
        z.strictObject({
          id: CheckID,
          reason: z.string().min(1).max(2000),
        }),
      )
      .max(500),
    uncertain: z.array(CheckID).max(500),
  }),
  checks: z
    .array(
      z.strictObject({
        id: CheckID,
        command: z.string().min(1).max(8000),
        result: z.enum(["passed", "failed"]),
        exitCode: z.number().int(),
        evidence: z.string().min(1).max(8000),
      }),
    )
    .max(500),
  finalCommit: Commit,
  concerns: z.array(z.string().min(1).max(2000)).max(100),
})
export type IntegrationReviewReport = z.infer<typeof IntegrationReviewReportSchema>

const ReviewID = z.uuid()
const RequestID = z.string().trim().min(1).max(200)
const Reason = z.string().trim().min(1).max(2000)

export const IntegrationReviewInput = z.discriminatedUnion("action", [
  z.strictObject({
    requestID: RequestID,
    action: z.literal("stage"),
    planID: z.uuid(),
    taskID: z.uuid().optional(),
    taskIDs: z.array(z.uuid()).min(2).max(100).optional(),
    attemptIDs: z
      .array(z.strictObject({ taskID: z.uuid(), attemptID: z.uuid() }))
      .max(100)
      .optional(),
    artifact: Commit,
    targetBranch: z.string().trim().min(1).max(240),
    expectedTargetHead: Commit,
    reason: Reason,
  }),
  z.strictObject({
    requestID: RequestID,
    action: z.literal("inspect"),
    reviewID: ReviewID,
  }),
  z.strictObject({
    requestID: RequestID,
    action: z.literal("start"),
    reviewID: ReviewID,
  }),
  z.strictObject({
    requestID: RequestID,
    action: z.literal("resume"),
    reviewID: ReviewID,
    reason: Reason,
  }),
  z.strictObject({
    requestID: RequestID,
    action: z.literal("reject"),
    reviewID: ReviewID,
    reason: Reason,
  }),
  z.strictObject({
    requestID: RequestID,
    action: z.literal("reconcile"),
    reviewID: ReviewID,
    expectedTargetHead: Commit,
    reason: Reason,
  }),
  z.strictObject({
    requestID: RequestID,
    action: z.literal("finalize"),
    reviewID: ReviewID,
    expectedTargetHead: Commit,
    reason: Reason,
  }),
])
export type IntegrationReviewInput = z.infer<typeof IntegrationReviewInput>

export const IntegrationReviewRecordSchema = z.strictObject({
  id: ReviewID,
  projectDirectory: z.string().min(1),
  planID: z.uuid(),
  scope: z.enum(["task", "plan"]),
  taskID: z.uuid().nullable(),
  taskIDs: z.array(z.uuid()).min(1).max(100),
  artifact: Commit,
  targetID: z.uuid().nullable(),
  targetBranch: z.string().min(1),
  targetBaselineHead: Commit,
  candidateHead: Commit,
  reviewedHead: Commit,
  finalCommit: Commit.nullable(),
  acceptedTargetHead: Commit.nullable(),
  workspace: z.string().min(1).nullable(),
  checks: z.array(IntegrationReviewCheckSchema),
  participants: z.array(
    z.strictObject({
      taskID: z.uuid(),
      attemptID: z.uuid(),
      artifact: Commit,
      baseCommit: Commit,
      checks: z.array(IntegrationReviewCheckSchema),
    }),
  ),
  state: z.enum([
    "staged",
    "queued",
    "starting",
    "reviewing",
    "uncertain",
    "interrupted",
    "report-ready",
    "repair-needed",
    "rejected",
    "reconciling",
    "accepted",
    "landed",
    "failed",
  ]),
  report: IntegrationReviewReportSchema.nullable(),
  sessionID: z.string().min(1).nullable(),
  promptID: z.string().min(1).nullable(),
  promptState: z.enum(["none", "intended", "sent", "uncertain"]).default("none"),
  model: ModelPolicy.nullable(),
  round: z.number().int().nonnegative(),
  reason: z.string().nullable(),
  reconciliationReason: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  version: z.number().int().positive(),
})
export type IntegrationReviewRecord = z.infer<typeof IntegrationReviewRecordSchema>

export const IntegrationReviewHistorySchema = z.strictObject({
  sequence: z.number().int().positive(),
  reviewID: ReviewID,
  requestID: z.string().min(1).nullable(),
  event: z.string().min(1),
  actor: z.string().min(1),
  payload: z.unknown(),
  createdAt: z.number().int().nonnegative(),
})
export type IntegrationReviewHistory = z.infer<typeof IntegrationReviewHistorySchema>
