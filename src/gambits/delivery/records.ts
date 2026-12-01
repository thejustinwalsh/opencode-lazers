import type { TaskRepository } from "../../storage.ts"
import type { Database } from "bun:sqlite"
import type { GambitCandidate } from "../store.ts"
import { DeliveryReceipt } from "./contract.ts"
import { fingerprint } from "../../identity.ts"
import { currentSupport } from "../evaluation/records.ts"

function policyFor(db: Database, projectKey: string) {
  const row = db
    .query<{ enabled: number; trials: number }, [string]>(
      "SELECT enabled,trials FROM gambit_delivery_policy WHERE project_key=? LIMIT 1",
    )
    .get(projectKey)
  return { enabled: row?.enabled !== 0, trials: row?.trials !== 0 }
}

export function deliveryPolicy(repository: TaskRepository, projectKey: string) {
  return repository.read((db) => policyFor(db, projectKey))
}

export function setDeliveryPolicy(
  repository: TaskRepository,
  projectKey: string,
  policy: { enabled: boolean; trials: boolean },
) {
  repository.atomic((db) =>
    db
      .query(
        `INSERT INTO gambit_delivery_policy(project_key,enabled,trials) VALUES(?,?,?)
     ON CONFLICT(project_key) DO UPDATE SET enabled=excluded.enabled,trials=excluded.trials`,
      )
      .run(projectKey, Number(policy.enabled), Number(policy.trials)),
  )
}

/** Current revisions, paged in SQL. A retired latest revision never revives an older one. */
export function candidatePage(
  repository: TaskRepository,
  projectKey: string,
  after = "",
): GambitCandidate[] {
  return repository.read((db) =>
    db
      .query<
        {
          id: string
          gambit_id: string
          revision: number
          run_id: string
          package_name: string
          package_version: string
          state: GambitCandidate["state"]
          payload_json: string
          created_at: number
        },
        [string, string]
      >(
        `SELECT c.id,c.gambit_id,c.revision,c.run_id,c.package_name,c.package_version,c.state,c.payload_json,c.created_at
     FROM gambit_candidates c WHERE c.project_key=? AND c.id>? AND c.state!='retired'
     AND NOT EXISTS(SELECT 1 FROM gambit_candidates newer WHERE newer.project_key=c.project_key
       AND newer.gambit_id=c.gambit_id AND newer.revision>c.revision)
     ORDER BY c.id LIMIT 100`,
      )
      .all(projectKey, after)
      .map((row) => ({
        id: row.id,
        projectKey,
        gambitID: row.gambit_id,
        revision: row.revision,
        runID: row.run_id,
        packageName: row.package_name,
        packageVersion: row.package_version,
        state: row.state,
        payload: JSON.parse(row.payload_json) as unknown,
        createdAt: row.created_at,
      })),
  )
}

export function deliveryPage(
  repository: TaskRepository,
  projectKey: string,
  input: { taskID?: string; candidateID?: string; after?: number; limit?: number } = {},
) {
  return repository.read((db) =>
    db
      .query<
        { sequence: number; receipt_json: string },
        [string, string | null, string | null, string | null, string | null, number, number]
      >(
        `SELECT sequence,receipt_json FROM gambit_deliveries
     WHERE project_key=? AND (? IS NULL OR task_id=?) AND (? IS NULL OR candidate_id=?) AND sequence>?
     ORDER BY sequence LIMIT ?`,
      )
      .all(
        projectKey,
        input.taskID ?? null,
        input.taskID ?? null,
        input.candidateID ?? null,
        input.candidateID ?? null,
        input.after ?? 0,
        Math.min(100, input.limit ?? 100),
      )
      .map((row) => ({
        sequence: row.sequence,
        receipt: DeliveryReceipt.parse(JSON.parse(row.receipt_json)),
      })),
  )
}

export function lookupPage(
  repository: TaskRepository,
  projectKey: string,
  input: { taskID?: string; lookupAfter?: number } = {},
) {
  return repository.read((db) =>
    db
      .query<
        {
          sequence: number
          id: string
          task_id: string
          attempt_id: string
          trigger_key: string
          created_at: number
          elapsed_ms: number
          result: string
        },
        [string, string | null, string | null, number]
      >(
        `SELECT sequence,id,task_id,attempt_id,trigger_key,created_at,elapsed_ms,result FROM gambit_delivery_lookups
     WHERE project_key=? AND (? IS NULL OR task_id=?) AND sequence>? ORDER BY sequence LIMIT 100`,
      )
      .all(projectKey, input.taskID ?? null, input.taskID ?? null, input.lookupAfter ?? 0),
  )
}

function currentCandidate(
  db: Database,
  receipt: DeliveryReceipt,
  candidateState: GambitCandidate["state"],
) {
  const current = db
    .query<{ state: string }, [string]>(
      `SELECT c.state FROM gambit_candidates c WHERE c.id=? AND NOT EXISTS(
        SELECT 1 FROM gambit_candidates n WHERE n.project_key=c.project_key AND n.gambit_id=c.gambit_id AND n.revision>c.revision)`,
    )
    .get(receipt.candidateID)
  return current && current.state === candidateState && current.state !== "retired"
}

function alreadyReserved(db: Database, receipt: DeliveryReceipt) {
  return db
    .query(
      "SELECT 1 FROM gambit_deliveries WHERE candidate_id=? AND task_id=? AND task_revision=? AND attempt_id=? AND (trigger_key=? OR ?='upfront') LIMIT 1",
    )
    .get(
      receipt.candidateID,
      receipt.taskID,
      receipt.taskRevision,
      receipt.attemptID,
      receipt.triggerKey,
      receipt.trigger,
    )
}

function assignArm(db: Database, receipt: DeliveryReceipt) {
  const assigned = { ...receipt }
  if (assigned.arm !== "with") return assigned
  if (assigned.policy === "selective-randomized-v2") {
    // Task-level deterministic allocation, independent of outcome/order/retries.
    // Randomization here means a uniform SHA-256 partition, not a model decision.
    const partition = Number.parseInt(
      fingerprint({
        project: assigned.projectKey,
        candidate: assigned.candidateID,
        task: assigned.taskID,
        revision: assigned.taskRevision,
      }).slice(0, 8),
      16,
    )
    assigned.arm = partition < 0x80000000 ? "with" : "without"
    assigned.probability = 0.5
    if (assigned.arm === "without") {
      assigned.text = ""
      assigned.tokens = 0
    }
    return assigned
  }
  const count = db
    .query<{ count: number }, [string]>(
      "SELECT COUNT(*) AS count FROM gambit_deliveries WHERE candidate_id=? AND json_extract(receipt_json,'$.trigger')='upfront'",
    )
    .get(receipt.candidateID)!.count
  assigned.assignmentOrdinal = count
  // Alternation is explicit, not randomized evidence; evaluation must account for time/order.
  assigned.arm = count % 2 === 0 ? "with" : "without"
  assigned.probability = assigned.arm === "with" ? 1 : 0
  if (assigned.arm === "without") {
    assigned.text = ""
    assigned.tokens = 0
  }
  return assigned
}

/** Runs inside the packet transaction so an incomplete packet cannot reserve a partial batch. */
export function reserveDelivery(
  db: Database,
  receipt: DeliveryReceipt,
  candidateState: GambitCandidate["state"],
) {
  if (!currentCandidate(db, receipt, candidateState) || alreadyReserved(db, receipt)) return
  if (
    candidateState === "active" &&
    receipt.trigger === "upfront" &&
    !currentSupport(db, receipt.candidateID, receipt.projectKey)
  )
    return
  const policy = policyFor(db, receipt.projectKey)
  if (
    !policy.enabled ||
    (candidateState === "candidate" && receipt.trigger === "upfront" && !policy.trials)
  )
    return undefined
  const assigned = assignArm(db, receipt)
  db.query(
    `INSERT INTO gambit_deliveries
      (id,project_key,candidate_id,task_id,task_revision,attempt_id,session_id,message_id,trigger_key,created_at,receipt_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    assigned.id,
    assigned.projectKey,
    assigned.candidateID,
    assigned.taskID,
    assigned.taskRevision,
    assigned.attemptID,
    assigned.sessionID,
    assigned.messageID,
    assigned.triggerKey,
    assigned.at,
    JSON.stringify(assigned),
  )
  return assigned
}
