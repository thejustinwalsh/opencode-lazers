import { z } from "zod"
import {
  IntegrationReviewCheckSchema,
  IntegrationReviewReportSchema,
  IntegrationReviewRecordSchema,
} from "./contract.ts"

const phases = IntegrationReviewRecordSchema.shape.state

export const IntegrationReviewInspectionSchema = z.strictObject({
  reviewID: z.uuid(),
  phase: phases,
  identity: z.strictObject({
    planID: z.uuid(),
    scope: z.enum(["task", "plan"]),
    taskID: z.uuid().nullable(),
    taskIDs: z.array(z.uuid()),
    artifact: z.string(),
    targetID: z.uuid().nullable(),
    targetBranch: z.string(),
    targetBaselineHead: z.string(),
    stagedHead: z.string(),
    reviewedHead: z.string(),
    participants: IntegrationReviewReportSchema.shape.candidate.shape.participants,
  }),
  session: z.strictObject({
    id: z.string().nullable(),
    model: IntegrationReviewRecordSchema.shape.model,
    round: z.number().int().nonnegative(),
  }),
  findings: IntegrationReviewReportSchema.shape.findings,
  fixes: IntegrationReviewReportSchema.shape.fixes,
  coverage: IntegrationReviewReportSchema.shape.coverage.nullable(),
  checks: z.array(IntegrationReviewCheckSchema),
  checkResults: IntegrationReviewReportSchema.shape.checks,
  finalCommit: z.string().nullable(),
  concerns: z.array(z.string()),
  reason: z.string().nullable(),
  reconciliationReason: z.string().nullable(),
  actions: z.array(
    z.enum(["inspect", "start", "resume", "reject", "reconcile", "finalize", "stage"]),
  ),
  updatedAt: z.number().int().nonnegative(),
})

export type IntegrationReviewInspection = z.infer<typeof IntegrationReviewInspectionSchema>

export function integrationReviewActions(state: IntegrationReviewInspection["phase"]) {
  switch (state) {
    case "staged":
      return ["start", "inspect", "reject"] as const
    case "queued":
    case "starting":
    case "reviewing":
    case "uncertain":
    case "interrupted":
    case "repair-needed":
      return ["inspect", "resume", "reject"] as const
    case "report-ready":
      return ["inspect", "finalize", "reconcile", "reject", "resume"] as const
    case "rejected":
    case "failed":
      return ["inspect", "resume", "stage"] as const
    case "accepted":
      return ["inspect", "reconcile"] as const
    case "landed":
      return ["inspect"] as const
  }
}

/** Durable review state projected for plan, task and trajectory readers. */
export function integrationReviewInspection(
  record: z.infer<typeof IntegrationReviewRecordSchema>,
): IntegrationReviewInspection {
  return IntegrationReviewInspectionSchema.parse({
    reviewID: record.id,
    phase: record.state,
    identity: {
      planID: record.planID,
      scope: record.scope,
      taskID: record.taskID,
      taskIDs: record.taskIDs,
      artifact: record.artifact,
      targetID: record.targetID,
      targetBranch: record.targetBranch,
      targetBaselineHead: record.targetBaselineHead,
      stagedHead: record.candidateHead,
      reviewedHead: record.reviewedHead,
      participants: record.participants.map(({ taskID, attemptID, artifact, baseCommit }) => ({
        taskID,
        attemptID,
        artifact,
        baseCommit,
      })),
    },
    session: { id: record.sessionID, model: record.model, round: record.round },
    findings: record.report?.findings ?? [],
    fixes: record.report?.fixes ?? [],
    coverage: record.report?.coverage ?? null,
    checks: record.checks,
    checkResults: record.report?.checks ?? [],
    finalCommit: record.finalCommit,
    concerns: record.report?.concerns ?? [],
    reason: record.reason,
    reconciliationReason: record.reconciliationReason,
    actions: integrationReviewActions(record.state),
    updatedAt: record.updatedAt,
  })
}
