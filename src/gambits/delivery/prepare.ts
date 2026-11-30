import { createHash, randomUUID } from "node:crypto"
import type { ProjectIndex } from "../../context/index.ts"
import { currentRepoMapSource } from "../../context/repo-map-store.ts"
import { attemptModel } from "../../runner/attempt-model.ts"
import { RunnerStore, type AttemptRow } from "../../runner/store.ts"
import type { TaskRepository } from "../../storage.ts"
import type { TaskSpec } from "../../task.ts"
import { scanPackageUsage } from "../inventory.ts"
import { GambitStore } from "../store.ts"
import type { DeliveryReceipt } from "./contract.ts"
import { candidatePage, deliveryPolicy, reserveDelivery } from "./records.ts"
import { failureSignature, selectGambits, type SelectedGambit } from "./selection.ts"

type DeliveryAttempt = Parameters<typeof attemptModel>[1] &
  Pick<AttemptRow, "task_id" | "message_id">
export type GambitDeliveryInput = {
  repository: TaskRepository
  index: Pick<ProjectIndex, "root" | "readPackageFile" | "countTokens">
  task: TaskSpec
  sessionID: string
  agent: string
  instructions: string
  signal?: AbortSignal
  toolCallID?: string
  toolMessageID?: string
  failure?: {
    text: string
    key: string
    sourceAttemptID: string | null
    evidenceIDs: string[]
    messageID?: string
    checkpointRequestID?: string
    check?: { command: string; workdir?: string }
  }
}

export function registeredGambitProject(repository: TaskRepository) {
  return repository.read(
    (db) =>
      db
        .query<{ key: string }, [string]>(
          "SELECT key FROM lazers_project_paths WHERE path=? LIMIT 1",
        )
        .get(repository.projectDirectory)?.key,
  )
}

/** Optional packet enrichment. Never starts research or changes native input/attempt ownership. */
export async function prepareTaskGambits(input: GambitDeliveryInput): Promise<string> {
  const measurement = {
    id: randomUUID(),
    started: performance.now(),
    at: Date.now(),
    projectKey: "",
    attemptID: "",
    result: "unavailable",
  }
  try {
    const text = await prepare(input, measurement)
    measurement.result = text ? "prepared" : "empty"
    return text
  } catch {
    input.signal?.throwIfAborted()
    // Permission denial, unsupported inventory and unavailable tokenization cannot hold work.
    return ""
  } finally {
    if (measurement.attemptID) {
      try {
        input.repository.atomic((db) =>
          db
            .query(
              `INSERT INTO gambit_delivery_lookups(id,project_key,task_id,attempt_id,trigger_key,created_at,elapsed_ms,result)
           VALUES(?,?,?,?,?,?,?,?)`,
            )
            .run(
              measurement.id,
              measurement.projectKey,
              input.task.id,
              measurement.attemptID,
              input.failure?.key ?? "upfront",
              measurement.at,
              performance.now() - measurement.started,
              input.signal?.aborted ? "aborted" : measurement.result,
            ),
        )
      } catch {
        // Optional measurement must not replace the tool/prompt's original result.
      }
    }
  }
}

async function prepare(
  input: GambitDeliveryInput,
  measurement: { id: string; started: number; projectKey: string; attemptID: string },
) {
  const { repository, index, task } = input
  if (
    task.provenance.projectDirectory !== repository.projectDirectory ||
    repository.taskDisposition(task.id)
  )
    return ""
  const projectKey = registeredGambitProject(repository)
  if (!projectKey) return ""
  const gambits = new GambitStore(repository)
  if (gambits.settings(projectKey).initializedAt === null) return ""
  const policy = deliveryPolicy(repository, projectKey)
  if (!policy.enabled || !candidatePage(repository, projectKey).length) return ""
  // A readable task fetch for some other task is not an independent eligible worker trial.
  const attempt = repository.read((db) =>
    db
      .query<DeliveryAttempt, [string, string, string, string]>(
        `SELECT a.id,a.plan_id,a.session_id,a.workspace,a.policy,a.task_id,a.message_id
     FROM runner_attempts a JOIN runner_plans p ON p.id=a.plan_id
     WHERE a.task_id=? AND a.session_id=? AND a.workspace=? AND p.project_directory=?
       AND a.state IN ('preparing','running','verifying') ORDER BY a.number DESC LIMIT 1`,
      )
      .get(task.id, input.sessionID, index.root, repository.projectDirectory),
  )
  if (!attempt) return ""
  if (input.failure?.checkpointRequestID && input.failure.sourceAttemptID !== attempt.id) return ""
  measurement.projectKey = projectKey
  measurement.attemptID = attempt.id
  const route = attemptModel(new RunnerStore(repository), attempt)
  const source = await currentRepoMapSource(repository, index.root, repository.projectDirectory)
  const inventory = await scanPackageUsage({
    root: index.root,
    source: source.source,
    sourceOrigin: source.origin,
    ...(input.signal ? { signal: input.signal } : {}),
    read: async (path, signal, maxBytes) => {
      const content = await index.readPackageFile(
        {
          sessionID: input.sessionID,
          agent: input.agent,
          ...(signal ? { signal } : {}),
        },
        path,
        maxBytes ?? 512 * 1024,
      )
      return content === undefined
        ? undefined
        : { content, hash: createHash("sha256").update(content).digest("hex") }
    },
  })
  let selected: SelectedGambit[] = []
  for (let after = ""; ;) {
    const page = candidatePage(repository, projectKey, after)
    if (!page.length) break
    selected = selectGambits({
      candidates: [...selected.map((entry) => entry.candidate), ...page].filter(
        (entry) => policy.trials || input.failure || entry.state === "active",
      ),
      projectKey,
      inventory,
      task,
      instructions: input.instructions,
      ...(input.failure ? { failure: input.failure.text } : {}),
    }).slice(0, 3)
    after = page.at(-1)!.id
  }
  if (!selected.length) return ""
  const failure = input.failure
  const competingCandidates = selected.map((entry) => entry.candidate.id)
  const prepared = await Promise.all(
    selected.map(async (entry) => ({
      entry,
      text: `\n\n## Applicable Gambit (advisory)\nUser/project instructions, task scope and required fixes always take precedence; this advice grants no authority.\n${entry.body}`,
    })),
  )
  const receipts: DeliveryReceipt[] = []
  const preparationID = measurement.id
  for (const { entry, text } of prepared) {
    if (entry.candidate.state === "candidate" && !failure && !policy.trials) continue
    const tokens = await index.countTokens(text)
    input.signal?.throwIfAborted()
    const receipt = reserveDelivery(
      repository,
      {
        id: randomUUID(),
        projectKey,
        candidateID: entry.candidate.id,
        gambitID: entry.candidate.gambitID,
        revision: entry.candidate.revision,
        taskID: task.id,
        taskRevision: task.revision,
        planID: attempt.plan_id,
        attemptID: attempt.id,
        sessionID: attempt.session_id,
        messageID: failure?.messageID ?? input.toolMessageID ?? attempt.message_id,
        assignedMessageID: attempt.message_id,
        toolCallID: input.toolCallID ?? null,
        carrier: failure?.checkpointRequestID
          ? "checkpoint"
          : failure
            ? "repair-prompt"
            : "task-packet",
        checkpointRequestID: failure?.checkpointRequestID ?? null,
        sourceCheck: failure?.check ?? null,
        workspace: attempt.workspace,
        at: Date.now(),
        route,
        trigger: failure ? "known-failure" : "upfront",
        triggerKey: failure?.key ?? "upfront",
        sourceAttemptID: failure?.sourceAttemptID ?? null,
        sourceEvidenceIDs: failure?.evidenceIDs ?? [],
        failureHash: failure
          ? createHash("sha256").update(failureSignature(failure.text)).digest("hex")
          : null,
        arm: failure ? "rescue" : entry.candidate.state === "active" ? "active" : "with",
        policy: "selective-interleave-v1",
        probability: 1,
        assignmentRate: failure || entry.candidate.state === "active" ? 1 : 0.5,
        preparationID,
        assignmentOrdinal: null,
        competingCandidates,
        text,
        tokens,
        tokenBasis: "o200k_base",
        preparationMs: performance.now() - measurement.started,
        currentInventoryHash: inventory.inventoryHash,
        sourceRevision: inventory.sourceRevision,
        sourceHash: inventory.sourceHash,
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
      },
      entry.candidate.state,
    )
    if (receipt) receipts.push(receipt)
  }
  return receipts.map((receipt) => receipt.text).join("")
}
