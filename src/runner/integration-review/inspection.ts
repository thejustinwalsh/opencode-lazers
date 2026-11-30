import { z } from "zod"
import {
  IntegrationReviewAction,
  integrationReviewActions,
  IntegrationReviewCheckSchema,
  IntegrationReviewParticipantSchema,
  IntegrationReviewRecordSchema,
  IntegrationReviewReportSchema,
  type IntegrationReviewRecord,
} from "./contract.ts"

const record = IntegrationReviewRecordSchema.shape
const report = IntegrationReviewReportSchema.shape

export const IntegrationReviewInspectionSchema = z.strictObject({
  reviewID: z.uuid(),
  phase: record.state,
  identity: z.strictObject({
    planID: record.planID,
    scope: record.scope,
    taskID: record.taskID,
    taskIDs: record.taskIDs,
    artifact: record.artifact,
    targetID: record.targetID,
    targetBranch: record.targetBranch,
    baselineHead: record.baselineHead,
    candidateHead: record.candidateHead,
    participants: z.array(IntegrationReviewParticipantSchema),
  }),
  session: z.strictObject({ id: record.sessionID, model: record.model, round: record.round }),
  findings: report.findings,
  fixes: report.fixes,
  coverage: report.coverage.nullable(),
  checks: z.array(IntegrationReviewCheckSchema),
  checkResults: report.checks,
  finalCommit: record.finalCommit,
  concerns: report.concerns,
  problems: record.problems,
  reason: record.reason,
  instructions: record.instructions,
  detail: record.detail,
  actions: z.array(IntegrationReviewAction),
  updatedAt: record.updatedAt,
})
type IntegrationReviewInspection = z.infer<typeof IntegrationReviewInspectionSchema>

/** Durable review state projected for plan, task and trajectory readers. */
export function integrationReviewInspection(
  review: IntegrationReviewRecord,
): IntegrationReviewInspection {
  return {
    reviewID: review.id,
    phase: review.state,
    identity: {
      planID: review.planID,
      scope: review.scope,
      taskID: review.taskID,
      taskIDs: review.taskIDs,
      artifact: review.artifact,
      targetID: review.targetID,
      targetBranch: review.targetBranch,
      baselineHead: review.baselineHead,
      candidateHead: review.candidateHead,
      participants: review.participants,
    },
    session: { id: review.sessionID, model: review.model, round: review.round },
    findings: review.report?.findings ?? [],
    fixes: review.report?.fixes ?? [],
    coverage: review.report?.coverage ?? null,
    checks: review.checks,
    checkResults: review.report?.checks ?? [],
    finalCommit: review.finalCommit,
    concerns: review.report?.concerns ?? [],
    problems: review.problems,
    reason: review.reason,
    instructions: review.instructions,
    detail: review.detail,
    actions: integrationReviewActions(review.state),
    updatedAt: review.updatedAt,
  }
}
