import { createHash, randomUUID } from "node:crypto"
import { fingerprint } from "../../identity.ts"
import type { attemptModel } from "../../runner/attempt-model.ts"
import type { AttemptRow } from "../../runner/store.ts"
import type { PackageInventory } from "../inventory.ts"
import type { DeliveryReceipt } from "./contract.ts"
import type { GambitDeliveryInput } from "./prepare.ts"
import { failureSignature, type SelectedGambit } from "./selection.ts"

function carrier(failure: GambitDeliveryInput["failure"]): DeliveryReceipt["carrier"] {
  if (failure?.checkpointRequestID) return "checkpoint"
  return failure ? "repair-prompt" : "task-packet"
}

function failureIdentity(failure: GambitDeliveryInput["failure"]) {
  return {
    trigger: failure ? ("known-failure" as const) : ("upfront" as const),
    triggerKey: failure?.key ?? "upfront",
    sourceAttemptID: failure?.sourceAttemptID ?? null,
    sourceEvidenceIDs: failure?.evidenceIDs ?? [],
    failureHash: failure
      ? createHash("sha256").update(failureSignature(failure.text)).digest("hex")
      : null,
  }
}

export function prepareReceipt(
  input: GambitDeliveryInput,
  context: {
    projectKey: string
    attempt: Pick<AttemptRow, "id" | "plan_id" | "session_id" | "message_id" | "workspace">
    route: ReturnType<typeof attemptModel>
    inventory: PackageInventory
    competingCandidates: string[]
    measurement: { id: string; started: number }
  },
  entry: SelectedGambit,
  text: string,
  tokens: number,
): DeliveryReceipt {
  const { attempt, projectKey, route, inventory, competingCandidates, measurement } = context
  const failure = input.failure
  const active = entry.candidate.state === "active"
  return {
    id: randomUUID(),
    projectKey,
    candidateID: entry.candidate.id,
    gambitID: entry.candidate.gambitID,
    revision: entry.candidate.revision,
    taskID: input.task.id,
    taskRevision: input.task.revision,
    planID: attempt.plan_id,
    attemptID: attempt.id,
    sessionID: attempt.session_id,
    messageID: failure?.messageID ?? input.toolMessageID ?? attempt.message_id,
    assignedMessageID: attempt.message_id,
    toolCallID: input.toolCallID ?? null,
    carrier: carrier(failure),
    checkpointRequestID: failure?.checkpointRequestID ?? null,
    sourceCheck: failure?.check ?? null,
    workspace: attempt.workspace,
    at: Date.now(),
    route,
    ...failureIdentity(failure),
    arm: failure ? "rescue" : active ? "active" : "with",
    policy: "selective-randomized-v2",
    probability: 1,
    assignmentRate: failure || active ? 1 : 0.5,
    preparationID: measurement.id,
    assignmentOrdinal: null,
    competingCandidates,
    text,
    tokens,
    tokenBasis: "o200k_base",
    preparationMs: performance.now() - measurement.started,
    currentInventoryHash: inventory.inventoryHash,
    sourceRevision: inventory.sourceRevision,
    sourceHash: inventory.sourceHash,
    evaluationInventory: fingerprint({
      manifest: inventory.manifestHash,
      lock: inventory.lockHash,
      definition: inventory.sourceDefinition,
      origin: inventory.sourceOrigin,
    }),
    target: entry.payload.guidance.pitfall,
    applicability: entry.payload.applicability,
    provenance: {
      local: {
        inventoryHash: entry.payload.provenance.local.inventoryHash,
        sourceRevision: entry.payload.provenance.local.sourceRevision,
        sourceHash: entry.payload.provenance.local.sourceHash,
      },
      research: entry.payload.provenance.research,
    },
  }
}
