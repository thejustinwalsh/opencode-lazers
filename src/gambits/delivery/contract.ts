import { z } from "zod"
import { ModelPolicy } from "../../runner/schema.ts"

/** Validate stored producer output too: old/partial records are not executable guidance. */
export const DeliveryPayload = z.object({
  schemaVersion: z.literal(1),
  applicability: z.object({
    packageName: z.string(),
    packageVersion: z.string(),
    workspace: z.string(),
    apis: z.array(z.string()),
    paths: z.array(z.string()),
  }),
  guidance: z.object({
    situation: z.string(),
    pitfall: z.string(),
    action: z.string(),
    example: z.string(),
  }),
  provenance: z.object({
    local: z
      .object({
        inventoryHash: z.string(),
        sourceRevision: z.string().nullable(),
        sourceHash: z.string(),
      })
      .passthrough(),
    research: z.object({
      status: z.literal("linked"),
      sources: z
        .array(
          z
            .object({
              url: z.string().url(),
              appliesTo: z.string(),
            })
            .passthrough(),
        )
        .min(1),
    }),
  }),
})
export type DeliveryPayload = z.infer<typeof DeliveryPayload>

export const DeliveryReceipt = z.object({
  id: z.string(),
  projectKey: z.string(),
  candidateID: z.string(),
  gambitID: z.string(),
  revision: z.number().int(),
  taskID: z.string(),
  taskRevision: z.number().int(),
  planID: z.string(),
  attemptID: z.string(),
  sessionID: z.string(),
  messageID: z.string(),
  assignedMessageID: z.string(),
  toolCallID: z.string().nullable(),
  carrier: z.enum(["task-packet", "repair-prompt", "checkpoint"]),
  checkpointRequestID: z.string().nullable(),
  sourceCheck: z.object({ command: z.string(), workdir: z.string().optional() }).nullable(),
  workspace: z.string(),
  at: z.number().int(),
  route: ModelPolicy,
  trigger: z.enum(["upfront", "known-failure"]),
  triggerKey: z.string(),
  sourceAttemptID: z.string().nullable(),
  sourceEvidenceIDs: z.array(z.string()),
  failureHash: z.string().nullable(),
  arm: z.enum(["active", "with", "without", "rescue"]),
  policy: z.enum(["selective-interleave-v1", "selective-randomized-v2"]),
  probability: z.number(),
  assignmentRate: z.number(),
  preparationID: z.string(),
  assignmentOrdinal: z.number().int().nullable(),
  competingCandidates: z.array(z.string()),
  text: z.string(),
  tokens: z.number().int(),
  tokenBasis: z.literal("o200k_base"),
  preparationMs: z.number(),
  currentInventoryHash: z.string(),
  sourceRevision: z.string().nullable(),
  sourceHash: z.string(),
  evaluationInventory: z.string().optional(),
  target: z.string(),
  applicability: DeliveryPayload.shape.applicability,
  provenance: DeliveryPayload.shape.provenance,
})
export type DeliveryReceipt = z.infer<typeof DeliveryReceipt>
