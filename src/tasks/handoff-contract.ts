import { z } from "zod"
import { CodeReviewIntegrationTargetSchema } from "../code-review/integrations/contract.ts"
import { SelfEvaluationPacket } from "../runner/completion-packet.ts"

export const TaskHandoffSchema = z.strictObject({
  binding: z.strictObject({
    taskID: z.uuid(),
    architectSessionID: z.string().min(1),
    phase: z.string().min(1),
    operationID: z.uuid().nullable(),
    attemptID: z.uuid().optional(),
    sessionID: z.string().min(1).nullable(),
    role: z.string().min(1),
    inputID: z.string().min(1).optional(),
    assistantID: z.string().min(1).optional(),
    callID: z.string().min(1).optional(),
    reviewID: z.uuid().optional(),
    completion: z
      .strictObject({
        routeState: z.string().min(1),
        failureCount: z.number().int().nonnegative(),
        failureLimit: z.number().int().positive(),
        feedback: z.string().optional(),
      })
      .optional(),
  }),
  target: CodeReviewIntegrationTargetSchema.pick({
    id: true,
    branch: true,
    baseBranch: true,
    pullRequest: true,
    remote: true,
    repository: true,
    landingTaskID: true,
    mergePolicy: true,
    stackPolicy: true,
    stack: true,
    delivery: true,
  })
    .extend({
      publication: z
        .strictObject({
          state: z.enum(["queued", "publishing", "published"]),
          reviewedCommit: z.string(),
          reason: z.string().nullable(),
          nextAttemptAt: z.number().nullable(),
        })
        .optional(),
    })
    .optional(),
  stackRelations: z
    .strictObject({
      reviewedParentTaskID: z.uuid().optional(),
      reviewedChildTaskIDs: z.array(z.uuid()).max(100),
    })
    .optional(),
  retainedWorkspace: z
    .strictObject({
      directory: z.string().min(1),
      approvedArtifact: z.string().min(1),
      head: z.string().nullable(),
      headChanged: z.boolean().optional(),
      driftUnknown: z.boolean().optional(),
      dirtyPaths: z.array(z.string()),
    })
    .optional(),
  taskState: z.string(),
  planState: z.string(),
  reason: z.string().nullable(),
  lastFailure: z
    .strictObject({
      attemptID: z.string(),
      sessionID: z.string(),
      feedback: z.string(),
    })
    .optional(),
  acceptedResult: z
    .strictObject({
      attemptID: z.uuid(),
      artifact: z.string().nullable(),
      result: z
        .strictObject({
          summary: z.string().nullable(),
          evidence: z.array(z.string()),
          findings: z.array(z.string()).optional(),
          observations: z.array(z.string()).optional(),
          decision: z.string().optional(),
        })
        .nullable(),
      routeState: z.string().nullable(),
      packet: SelfEvaluationPacket.nullable(),
    })
    .optional(),
  checkEvidence: z.array(
    z.strictObject({
      id: z.string().min(1),
      checkID: z.string().nullable(),
      artifact: z.string().nullable(),
      outcome: z.enum(["passed", "failed", "unknown"]),
      exitCode: z.number().int().nullable(),
    }),
  ),
  integrationReview: z
    .strictObject({
      reviewID: z.uuid(),
      state: z.string().min(1),
      report: z
        .strictObject({
          finalCommit: z.string().nullable(),
          findings: z.array(
            z.strictObject({
              id: z.string().min(1),
              severity: z.string().min(1),
              summary: z.string().min(1),
              disposition: z.string().min(1),
              path: z.string().optional(),
            }),
          ),
          fixes: z.array(
            z.strictObject({
              commit: z.string().min(1),
              summary: z.string().min(1),
            }),
          ),
          checks: z.array(
            z.strictObject({
              id: z.string().min(1),
              exitCode: z.number().int().nullable(),
              evidence: z.string().nullable(),
            }),
          ),
          concerns: z.array(z.string()),
        })
        .nullable(),
      completion: z
        .strictObject({
          routeState: z.string(),
          failureCount: z.number().int().nonnegative(),
          failureLimit: z.number().int().positive(),
          score: z.number().nullable(),
          feedback: z.string().nullable(),
          packet: SelfEvaluationPacket.nullable(),
        })
        .nullable(),
      concerns: z.array(z.string()),
      problems: z.array(z.string()),
    })
    .optional(),
  nextDuty: z.strictObject({
    role: z.string().min(1),
    action: z.string().min(1),
    brief: z.string().min(1),
  }),
})
export type TaskHandoff = z.infer<typeof TaskHandoffSchema>
