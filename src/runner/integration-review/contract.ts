import { z } from "zod"
import { ModelPolicy } from "../schema.ts"
import type { AdoptionIntegrationQualification } from "../integration/adopted-source.ts"
import { SelfEvaluationPacket } from "../completion-packet.ts"

const Commit = z.string().regex(/^[a-f0-9]{40,64}$/i)
const CheckID = z.string().min(1)
const Text = z.string().trim().min(1)
const AdoptionQualificationSchema = z
  .object({
    adoptionID: z.uuid(),
    inputFingerprint: z.string().regex(/^(?:v2:)?[a-f0-9]{64}$/),
    planRevision: z.int().positive(),
    taskRevision: z.int().positive(),
    originalAttemptID: z.uuid(),
    originalAttemptState: z.string().min(1),
    originalArtifact: Commit,
    descendantCommit: Commit,
    combinedArtifact: Commit,
    candidateWorkspace: z.string().min(1).max(4096).optional(),
    candidateBranch: z.string().min(1).max(512).optional(),
    candidateTree: Commit.optional(),
    candidateIndex: Commit.optional(),
    taskCheckFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    combinedCheckFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .superRefine((qualification, context) => {
    const candidateFields = [
      qualification.candidateWorkspace,
      qualification.candidateBranch,
      qualification.candidateTree,
      qualification.candidateIndex,
    ]
    const count = candidateFields.filter((value) => value !== undefined).length
    if (count !== 0 && count !== candidateFields.length)
      context.addIssue({
        code: "custom",
        path: ["candidateWorkspace"],
        message: "Explicit candidate identity must include workspace, branch, tree and index",
      })
  }) satisfies z.ZodType<AdoptionIntegrationQualification>

export const IntegrationReviewCheckSchema = z.object({
  id: CheckID,
  scope: z.enum(["task", "combined"]),
  taskID: z.uuid().nullable(),
  command: z.string().min(1),
  runtimeReceipt: z
    .object({
      source: z.enum(["task", "combined", "adoption", "retained"]),
      checkID: CheckID,
      runID: z.string().min(1),
      startedAt: z.number(),
      endedAt: z.number(),
    })
    .optional(),
})
export type IntegrationReviewCheck = z.infer<typeof IntegrationReviewCheckSchema>

/** An attempt ID is null when the accepted artifact came from an adopted descendant. */
export const IntegrationReviewParticipantSchema = z.object({
  taskID: z.uuid(),
  attemptID: z.uuid().nullable(),
  artifact: Commit,
  baseCommit: Commit.nullable(),
  adoptionQualification: AdoptionQualificationSchema.optional(),
})
export type IntegrationReviewParticipant = z.infer<typeof IntegrationReviewParticipantSchema>

const IntegrationReviewReportFields = {
  findings: z
    .array(
      z.object({
        id: CheckID,
        severity: z.enum(["critical", "high", "medium", "low", "informational"]),
        summary: Text,
        path: z.string().optional(),
        disposition: z
          .enum(["fixed", "open", "withdrawn"])
          .describe("withdrawn: an earlier finding that turned out not to be a defect."),
      }),
    )
    .default([]),
  fixes: z
    .array(
      z.object({
        commit: Commit,
        summary: Text,
        findingIDs: z.array(CheckID).default([]),
        paths: z.array(z.string()).default([]),
      }),
    )
    .default([])
    .describe("Commits appended after the staged candidate, in this or an earlier round."),
  coverage: z.object({
    selected: z.array(CheckID),
    omitted: z.array(z.object({ id: CheckID, reason: Text })).default([]),
    uncertain: z.array(CheckID).default([]),
  }),
  checks: z
    .array(z.object({ id: CheckID, exitCode: z.int(), evidence: Text }))
    .describe("The observed result of every selected check."),
  finalCommit: Commit.describe("The review worktree's current HEAD."),
  concerns: z.array(Text).default([]),
} as const
const FullIntegrationReviewReportSchema = z.object(IntegrationReviewReportFields)
const PacketOnlySchema = z.strictObject({ selfEvaluation: SelfEvaluationPacket })

/** The Auditor may submit either a complete work report or the staged packet alone. */
export const IntegrationReviewReportInputSchema = z.union([
  FullIntegrationReviewReportSchema.extend({ selfEvaluation: SelfEvaluationPacket.optional() }),
  PacketOnlySchema,
])
export type IntegrationReviewReportInput = z.infer<typeof IntegrationReviewReportInputSchema>

/** Runtime-owned completion state. It is durable beside, never inside, the authored report. */
export const IntegrationReviewCompletionSchema = z.object({
  routeState: z.enum([
    "awaiting_work",
    "checking",
    "awaiting_packet",
    "judging",
    "passed",
    "failed",
  ]),
  score: z.number().min(0).max(1).optional(),
  failureCount: z.int().nonnegative(),
  failureLimit: z.int().positive(),
  feedback: z.string().trim().min(1).max(2_000).optional(),
  packet: SelfEvaluationPacket.optional(),
  assistantID: z.string().min(1).optional(),
  callID: z.string().min(1).optional(),
  inputID: z.string().min(1).optional(),
})
export type IntegrationReviewCompletion = z.infer<typeof IntegrationReviewCompletionSchema>

/** Stored authored report. Runtime completion is stored in the review row instead. */
export const IntegrationReviewReportSchema = FullIntegrationReviewReportSchema.extend({
  selfEvaluation: SelfEvaluationPacket.optional(),
})
export type IntegrationReviewReport = z.infer<typeof IntegrationReviewReportSchema>

const ReviewID = z.uuid()
const RequestID = z.string().trim().min(1).max(200)
const Reason = z.string().trim().min(1)

export const IntegrationReviewInput = z.discriminatedUnion("action", [
  z.strictObject({
    requestID: RequestID,
    action: z.literal("stage"),
    planID: z.uuid(),
    taskID: z.uuid().optional(),
    taskIDs: z.array(z.uuid()).min(2).optional(),
    attemptIDs: z.array(z.strictObject({ taskID: z.uuid(), attemptID: z.uuid() })).optional(),
    artifact: Commit.describe("The accepted task or combined plan artifact."),
    candidate: Commit.optional().describe(
      "The commit to review, containing every participant; defaults to the artifact.",
    ),
    targetBranch: z.string().trim().min(1),
    reason: Reason,
  }),
  z.strictObject({
    requestID: RequestID.optional(),
    action: z.literal("inspect"),
    reviewID: ReviewID,
  }),
  z.strictObject({ requestID: RequestID, action: z.literal("start"), reviewID: ReviewID }),
  z.strictObject({
    requestID: RequestID,
    action: z.literal("resume"),
    reviewID: ReviewID,
    reason: Reason.describe("The Auditor receives this as the round's instructions."),
  }),
  z.strictObject({
    requestID: RequestID,
    action: z.literal("change-model"),
    reviewID: ReviewID,
    expectedModel: ModelPolicy,
    model: ModelPolicy,
    reason: Reason.describe(
      "Explicit authorization for changing this stopped review's exact route; does not resume it.",
    ),
  }),
  z.strictObject({
    requestID: RequestID,
    action: z.literal("reject"),
    reviewID: ReviewID,
    reason: Reason,
  }),
])
export type IntegrationReviewInput = z.infer<typeof IntegrationReviewInput>

export const IntegrationReviewState = z.enum([
  "staged",
  "running",
  "reported",
  "stopped",
  "rejected",
  "superseded",
  "landed",
])
export type IntegrationReviewState = z.infer<typeof IntegrationReviewState>

export const IntegrationReviewRecordSchema = z.object({
  id: ReviewID,
  projectDirectory: z.string().min(1),
  planID: z.uuid(),
  scope: z.enum(["task", "plan"]),
  taskID: z.uuid().nullable(),
  taskIDs: z.array(z.uuid()),
  artifact: Commit,
  targetID: z.uuid().nullable(),
  targetBranch: z.string().min(1),
  /** Where the reviewed range starts: the candidate's merge base with the target at staging. */
  baselineHead: Commit,
  candidateHead: Commit,
  finalCommit: Commit.nullable(),
  workspace: z.string().min(1).nullable(),
  checks: z.array(IntegrationReviewCheckSchema),
  participants: z.array(IntegrationReviewParticipantSchema),
  state: IntegrationReviewState,
  report: IntegrationReviewReportSchema.nullable(),
  completion: IntegrationReviewCompletionSchema.nullable().optional(),
  /** Why the stored report is incomplete; empty means the Architect may judge it for landing. */
  problems: z.array(z.string()),
  architectSessionID: z.string().min(1),
  sessionID: z.string().min(1).nullable(),
  promptID: z.string().min(1).nullable(),
  promptSent: z.boolean(),
  model: ModelPolicy.nullable(),
  round: z.int().nonnegative(),
  /** The Architect's staging reason. */
  reason: z.string(),
  /** The Architect's instructions for the current round. */
  instructions: z.string().nullable(),
  /** The newest state change's explanation. */
  detail: z.string().nullable(),
  createdAt: z.int().nonnegative(),
  updatedAt: z.int().nonnegative(),
  version: z.int().positive(),
})
export type IntegrationReviewRecord = z.infer<typeof IntegrationReviewRecordSchema>

export const IntegrationReviewAction = z.enum([
  "inspect",
  "start",
  "resume",
  "reject",
  "change-model",
])

/** What the Architect may do next; landing is `lz-plan-command` integrated. */
export function integrationReviewActions(state: IntegrationReviewState) {
  const actions: z.infer<typeof IntegrationReviewAction>[] = ["inspect"]
  if (state === "staged") actions.push("start")
  if (["reported", "stopped", "rejected"].includes(state)) actions.push("resume")
  if (["staged", "running", "reported", "stopped"].includes(state)) actions.push("reject")
  if (state === "stopped") actions.push("change-model")
  return actions
}
