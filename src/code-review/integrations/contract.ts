import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import { CodeReviewComparisonSchema } from "../contract.ts"

export const CodeReviewIntegrationPullRequestSchema = z.strictObject({
  id: z.string().min(1).max(256),
  number: z.int().positive().nullable(),
  url: z.url(),
  title: z.string().max(512).nullable(),
})
export type CodeReviewIntegrationPullRequest = z.infer<
  typeof CodeReviewIntegrationPullRequestSchema
>

export const CodeReviewReviewPolicySchema = z.strictObject({
  requiredReviewers: z.array(z.string().trim().min(1).max(256)).max(50).default([]),
  requiredChecks: z.array(z.string().trim().min(1).max(256)).max(100).default([]),
  requiredHumanApprovals: z.int().min(0).max(50).default(0),
  reviewApps: z.array(z.string().trim().min(1).max(256)).max(20).default([]),
  promoteDraft: z.boolean().default(false),
  draftChecks: z.array(z.string().trim().min(1).max(256)).max(100).default([]),
})
export type CodeReviewReviewPolicy = z.infer<typeof CodeReviewReviewPolicySchema>

export const TaskStackSummarySchema = z.object({
  stackNumber: z.int().positive(),
  memberPullRequest: z.int().positive().nullable(),
  memberState: z.enum(["OPEN", "CLOSED", "MERGED"]).nullable(),
  topPullRequest: z.int().positive().nullable(),
  selectedThrough: z.int().positive().nullable(),
  selectedTrunk: z.string().min(1).nullable(),
  selectedUpper: z.int().positive().nullable(),
  predecessorPullRequest: z.int().positive().nullable(),
  successorPullRequest: z.int().positive().nullable(),
  lastObservedAt: z.int().nullable(),
  watchState: z.enum(["queued", "polling", "ready", "retrying", "terminal"]),
  lastError: z.string().nullable(),
  nextAttemptAt: z.int(),
})

export const TaskPrDeliverySchema = z.strictObject({
  review: z
    .object({
      state: z.string(),
      head: z.string(),
      base: z.string(),
      baseRevision: z.string().nullable(),
      observedAt: z.int(),
      brief: z.string(),
      actionID: z.string().nullable(),
      requestedReviewers: z.array(z.string()).optional(),
      approvals: z.array(z.string()).optional(),
      jobs: z
        .array(
          z.object({ name: z.string(), status: z.string(), conclusion: z.string().nullable() }),
        )
        .optional(),
      mergeSubmitted: z.boolean().optional(),
      unresolvedThreads: z.int().optional(),
      reviewDecision: z.string().nullable().optional(),
    })
    .optional(),
  state: z.enum(["bound", "standalone", "stacked", "merged", "closed", "reconcile"]),
  pullRequestNumber: z.int().positive(),
  pullRequestURL: z.url(),
  reviewedHead: z.string().min(1),
  destinationBaseBranch: z.string().min(1),
  expectedBaseBranch: z.string().min(1),
  currentBaseBranch: z.string().nullable(),
  currentBaseRevision: z.string().nullable(),
  currentHead: z.string().nullable(),
  currentMergedAt: z.string().nullable(),
  currentMergeCommit: z.string().nullable(),
  currentStackNumber: z.int().positive().nullable(),
  currentStackMembers: z.array(z.int().positive()).max(100).nullable(),
  currentBelowPullRequest: z.int().positive().nullable(),
  currentAbovePullRequest: z.int().positive().nullable(),
  lastStackNumber: z.int().positive().nullable(),
  lastStackMembers: z.array(z.int().positive()).max(100).nullable(),
  lastBelowPullRequest: z.int().positive().nullable(),
  lastAbovePullRequest: z.int().positive().nullable(),
  reason: z.string().nullable(),
  nextWakeAt: z.int().nullable(),
  lastObservedAt: z.int().nullable(),
})
export type TaskPrDelivery = z.infer<typeof TaskPrDeliverySchema>

export const CodeReviewIntegrationTargetSchema = z.strictObject({
  id: z.string().uuid(),
  projectID: z.string().min(1).max(256),
  taskIDs: z
    .array(z.string().uuid())
    .min(1)
    .refine((taskIDs) => new Set(taskIDs).size === taskIDs.length),
  branch: z.string().min(1).max(512),
  baseBranch: z.string().min(1).max(512),
  baseRevision: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  remote: z.string().min(1).max(128).nullable().optional(),
  repository: z.string().min(1).max(512).nullable().optional(),
  landingTaskID: z.string().uuid().nullable().optional(),
  mergePolicy: z.enum(["manual", "auto"]).nullable().optional(),
  stackPolicy: z.enum(["independent", "together"]).nullable().optional(),
  reviewPolicy: CodeReviewReviewPolicySchema.nullable().optional(),
  pullRequest: CodeReviewIntegrationPullRequestSchema.nullable(),
  stack: TaskStackSummarySchema.optional(),
  delivery: TaskPrDeliverySchema.optional(),
  createdAt: z.int().nonnegative(),
  updatedAt: z.int().nonnegative(),
})
export type CodeReviewIntegrationTarget = z.infer<typeof CodeReviewIntegrationTargetSchema>

const CodeReviewIntegrationBatchSchema = z
  .strictObject({
    batchID: z.string().uuid(),
    taskIDs: z.array(z.string().uuid()).min(2),
  })
  .refine((batch) => new Set(batch.taskIDs).size === batch.taskIDs.length)

export const CodeReviewIntegrationSchema = z
  .strictObject({
    id: z.string().uuid(),
    target: CodeReviewIntegrationTargetSchema.nullable(),
    taskID: z.string().uuid(),
    planID: z.string().uuid().nullable(),
    attemptID: z.string().uuid().nullable(),
    sourceBaseRevision: z
      .string()
      .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
      .nullable(),
    sourceArtifactRevision: z
      .string()
      .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
      .nullable(),
    sourceWorkspaceID: z.string().min(1).max(512).nullable(),
    /** The durable pass that qualified a candidate without changing its original worker attempt. */
    retainedQualification: z
      .strictObject({
        operationID: z.uuid(),
        planRevision: z.int().positive(),
        taskRevision: z.int().positive(),
        originalAttemptID: z.uuid(),
        originalArtifact: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
        originalSessionID: z.string().min(1),
        originalMessageID: z.string().min(1),
        originalWorkspace: z.string().min(1),
      })
      .optional(),
    targetBeforeRevision: z
      .string()
      .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
      .nullable(),
    targetAfterRevision: z
      .string()
      .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
      .nullable(),
    landedCommits: z.array(z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)),
    proofID: z.string().min(1).max(512).nullable(),
    lineage: z.enum(["proven", "uncertain"]),
    batch: CodeReviewIntegrationBatchSchema.nullable(),
    createdAt: z.int().nonnegative(),
  })
  .superRefine((integration, ctx) => {
    if (integration.batch && !integration.batch.taskIDs.includes(integration.taskID))
      ctx.addIssue({
        code: "custom",
        path: ["batch", "taskIDs"],
        message: "Integration task must belong to its shared batch",
      })
    if (integration.batch) {
      if (!integration.target)
        ctx.addIssue({
          code: "custom",
          path: ["target"],
          message: "Shared batch integration requires an integration target",
        })
      else if (
        integration.batch.taskIDs.some((taskID) => !integration.target!.taskIDs.includes(taskID))
      )
        ctx.addIssue({
          code: "custom",
          path: ["batch", "taskIDs"],
          message: "Shared batch tasks must belong to the associated integration target",
        })
    }
  })
export type CodeReviewIntegration = z.infer<typeof CodeReviewIntegrationSchema>

const CodeReviewIntegrationCursorSchema = z.strictObject({
  createdAt: z.int().nonnegative(),
  integrationID: z.string().uuid(),
})

export const CodeReviewIntegrationsListInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  taskID: z.string().uuid(),
  limit: z.int().min(1).max(100).optional(),
  cursor: CodeReviewIntegrationCursorSchema.optional(),
})

export const CodeReviewIntegrationsListOutputSchema = z.strictObject({
  integrations: z.array(CodeReviewIntegrationSchema),
  nextCursor: CodeReviewIntegrationCursorSchema.nullable(),
})

export const CodeReviewIntegrationsResolveInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  taskID: z.string().uuid(),
  integrationID: z.string().uuid(),
})

export const CodeReviewPlanTargetInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  taskID: z.string().uuid(),
  planID: z.string().uuid(),
})

export const CodeReviewIntegrationBaselineInputSchema = z.strictObject({
  sessionID: z.string().min(1).max(256),
  taskID: z.string().uuid(),
  comparisonID: z.string().min(1).max(256),
})

export const CodeReviewIntegratedComparisonSchema = z.strictObject({
  comparison: CodeReviewComparisonSchema,
  integration: CodeReviewIntegrationSchema,
})
export type CodeReviewIntegratedComparison = z.infer<typeof CodeReviewIntegratedComparisonSchema>

export const CodeReviewIntegrations = Rpc.define({
  id: "lazers.codeReviewIntegrations",
  events: {},
  methods: {
    baseline: {
      input: CodeReviewIntegrationBaselineInputSchema,
      output: CodeReviewIntegrationSchema.nullable(),
    },
    planTarget: {
      input: CodeReviewPlanTargetInputSchema,
      output: CodeReviewIntegrationTargetSchema.nullable(),
    },
    list: {
      input: CodeReviewIntegrationsListInputSchema,
      output: CodeReviewIntegrationsListOutputSchema,
    },
    resolve: {
      input: CodeReviewIntegrationsResolveInputSchema,
      output: CodeReviewIntegratedComparisonSchema,
    },
  },
})
