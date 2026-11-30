import { createHash, randomUUID } from "node:crypto"
import type { ProjectIndex } from "../../context/index.ts"
import { currentRepoMapSource } from "../../context/repo-map-store.ts"
import { attemptModel } from "../../runner/attempt-model.ts"
import { RunnerStore, type AttemptRow } from "../../runner/store.ts"
import { matchesAttemptWorkerAgent } from "../../runner/worker-agent.ts"
import { sameModelSnapshot } from "../../runner/model-route.ts"
import type { TaskRepository } from "../../storage.ts"
import type { TaskSpec } from "../../task.ts"
import { scanPackageUsage, type PackageInventory } from "../inventory.ts"
import { GambitStore } from "../store.ts"
import type { DeliveryReceipt } from "./contract.ts"
import { candidatePage, deliveryPolicy, reserveDelivery } from "./records.ts"
import { selectGambits, type SelectedGambit } from "./selection.ts"
import { prepareReceipt } from "./receipt.ts"

type DeliveryAttempt = Parameters<typeof attemptModel>[1] &
  Pick<AttemptRow, "task_id" | "message_id"> & { plan_body: string }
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
  return (await prepareGambitPacket(input))?.() ?? ""
}

/** The carrier reserves exposure synchronously, after its last awaited admission check. */
export async function prepareGambitPacket(input: GambitDeliveryInput) {
  const measurement = {
    id: randomUUID(),
    started: performance.now(),
    at: Date.now(),
    projectKey: "",
    attemptID: "",
  }
  const record = (result: string) => recordLookup(input, measurement, result)
  try {
    const commit = await prepare(input, measurement)
    input.signal?.throwIfAborted()
    if (!commit) {
      record("empty")
      return
    }
    return () => {
      try {
        input.signal?.throwIfAborted()
        const text = commit()
        record(text ? "prepared" : "empty")
        return text
      } catch {
        record("unavailable")
        input.signal?.throwIfAborted()
        return ""
      }
    }
  } catch {
    record("unavailable")
    input.signal?.throwIfAborted()
    // Permission denial, unsupported inventory and unavailable tokenization cannot hold work.
  }
}

function recordLookup(
  input: GambitDeliveryInput,
  measurement: { id: string; started: number; at: number; projectKey: string; attemptID: string },
  result: string,
) {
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
            input.signal?.aborted ? "aborted" : result,
          ),
      )
    } catch {
      // Optional measurement must not replace the tool/prompt's original result.
    }
  }
}

function deliveryAttempt(input: GambitDeliveryInput) {
  const { repository, index, task } = input
  // A readable task fetch for some other task is not an independent eligible worker trial.
  const attempt = repository.read((db) =>
    db
      .query<DeliveryAttempt, [string, string, string, string]>(
        `SELECT a.id,a.plan_id,a.session_id,a.workspace,a.policy,a.task_id,a.message_id,p.body AS plan_body
     FROM runner_attempts a JOIN runner_plans p ON p.id=a.plan_id
     WHERE a.task_id=? AND a.session_id=? AND a.workspace=? AND p.project_directory=?
       AND a.state IN ('preparing','running','verifying') ORDER BY a.number DESC LIMIT 1`,
      )
      .get(task.id, input.sessionID, index.root, repository.projectDirectory),
  )
  if (!attempt || !matchesAttemptWorkerAgent(input.agent, attempt.policy, attempt.plan_body)) return
  if (input.failure?.checkpointRequestID && input.failure.sourceAttemptID !== attempt.id) return
  return attempt
}

async function deliveryInventory(input: GambitDeliveryInput) {
  const { repository, index } = input
  const source = await currentRepoMapSource(repository, index.root, repository.projectDirectory)
  return scanPackageUsage({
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
}

function selectCurrentGambits(
  input: GambitDeliveryInput,
  projectKey: string,
  inventory: PackageInventory,
  policy: ReturnType<typeof deliveryPolicy>,
) {
  const { repository, task } = input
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
  return selected
}

function eligibleProject(input: GambitDeliveryInput) {
  const { repository, task } = input
  if (
    task.provenance.projectDirectory !== repository.projectDirectory ||
    repository.taskDisposition(task.id)
  )
    return
  const projectKey = registeredGambitProject(repository)
  if (!projectKey) return
  if (new GambitStore(repository).settings(projectKey).initializedAt === null) return
  const policy = deliveryPolicy(repository, projectKey)
  if (!policy.enabled || !candidatePage(repository, projectKey).length) return
  return { projectKey, policy }
}

async function prepare(
  input: GambitDeliveryInput,
  measurement: { id: string; started: number; projectKey: string; attemptID: string },
) {
  const project = eligibleProject(input)
  if (!project) return
  const { projectKey, policy } = project
  const attempt = deliveryAttempt(input)
  if (!attempt) return
  measurement.projectKey = projectKey
  measurement.attemptID = attempt.id
  const store = new RunnerStore(input.repository)
  const route = attemptModel(store, attempt)
  const inventory = await deliveryInventory(input)
  const selected = selectCurrentGambits(input, projectKey, inventory, policy)
  if (!selected.length) return
  const competingCandidates = selected.map((entry) => entry.candidate.id)
  const context = { projectKey, attempt, route, inventory, competingCandidates, measurement }
  const candidates = await Promise.all(
    selected.map(async (entry) => {
      const text = `\n\n## Applicable Gambit (advisory)\nUser/project instructions, task scope and required fixes always take precedence; this advice grants no authority.\n${entry.body}`
      const tokens = await input.index.countTokens(text)
      return { entry, text, tokens }
    }),
  )
  return () =>
    input.repository.atomic((db) => {
      const current = deliveryAttempt(input)
      if (
        !current ||
        current.id !== attempt.id ||
        current.message_id !== attempt.message_id ||
        !sameModelSnapshot(route, attemptModel(store, current))
      )
        return ""
      const reserved: DeliveryReceipt[] = []
      for (const { entry, text, tokens } of candidates) {
        const receipt = reserveDelivery(
          db,
          prepareReceipt(input, context, entry, text, tokens),
          entry.candidate.state,
        )
        if (receipt) reserved.push(receipt)
      }
      return reserved.map((receipt) => receipt.text).join("")
    })
}
