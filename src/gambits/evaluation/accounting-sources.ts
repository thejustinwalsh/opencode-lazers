import type { Database } from "bun:sqlite"
import type { TaskRepository } from "../../storage.ts"
import type { ManagedUsageIndexReader } from "../../models/managed-usage-valuation.ts"
import {
  valueOwnedOperation,
  sumMeasured,
  type OperationValue,
} from "../../models/operation-valuation.ts"
import { readOwnedOperation, type OwnedOperation } from "../../managed-usage/owned-operation.ts"
import { activeSpanUnion } from "../../trajectory/operation-effort.ts"
import { fingerprint } from "../../identity.ts"
import type { RunnerCheckReceipt } from "../../runner/artifacts.ts"

export type SourceInput = {
  operation: OwnedOperation
  taskID: string | null
  category: "work" | "initialization" | "review"
  noInference?: boolean
  inventorySpan?: { startedAt: number; endedAt: number } | null
  marketStamp?: string
}

function operationRoute(raw: string) {
  const model = JSON.parse(raw) as { providerID?: string; id?: string; variant?: string } | null
  return model?.providerID && model.id
    ? { providerID: model.providerID, modelID: model.id, variant: model.variant ?? null }
    : null
}

export function saveSource(
  repository: TaskRepository,
  projectKey: string,
  input: SourceInput,
  value: OperationValue,
  at: number,
) {
  const source = { input, ...value, publication: 1 }
  const serialized = JSON.stringify(source)
  repository.atomic((db) => {
    const previous = db
      .query<{ sequence: number; source_json: string }, [string, string]>(
        `SELECT s.sequence,s.source_json FROM gambit_economic_current c
         JOIN gambit_economic_sources s ON s.sequence=c.sequence
         WHERE c.project_key=? AND c.operation_key=?`,
      )
      .get(projectKey, input.operation.id)
    if (previous?.source_json === serialized) return
    // Re-observing an older value appends a publication at a new position.
    // Historical cohort reads use that position instead of cloning all links.
    const key = fingerprint([previous?.sequence ?? null, JSON.parse(serialized)])
    db.query(
      `INSERT INTO gambit_economic_sources
      (source_key,project_key,operation_key,task_id,category,money,effort,source_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(source_key) DO NOTHING`,
    ).run(
      key,
      projectKey,
      input.operation.id,
      input.taskID,
      input.category,
      value.money,
      value.effort,
      serialized,
      at,
    )
    db.query(
      `INSERT INTO gambit_economic_current(project_key,operation_key,sequence)
      SELECT ?,?,sequence FROM gambit_economic_sources WHERE source_key=?
      ON CONFLICT(project_key,operation_key) DO UPDATE SET sequence=excluded.sequence
      WHERE gambit_economic_current.sequence IS NOT excluded.sequence`,
    ).run(projectKey, input.operation.id, key)
  })
}

function checkSpan(check: RunnerCheckReceipt) {
  const settled = check.phasesComplete !== false && check.processCleanup?.state !== "uncertain"
  return {
    startedAt: settled && Number.isFinite(check.startedAt) ? check.startedAt : null,
    endedAt: settled && Number.isFinite(check.endedAt) ? check.endedAt : null,
  }
}

function checkSpans(db: Database, attemptID: string) {
  const rows = db
    .query<{ sequence: number; body: string | null }, [string]>(
      `SELECT sequence,body FROM (
          SELECT 2*rowid AS sequence,body FROM runner_evidence
           WHERE attempt_id=?1 AND kind='verification'
          UNION ALL
          SELECT 2*rowid+1 AS sequence,json_extract(receipt,'$.check') AS body FROM runner_effects
           WHERE attempt_id=?1 AND (kind='mechanical-fix' OR kind LIKE 'verify:%')
        ) ORDER BY sequence LIMIT 129`,
    )
    .all(attemptID)
  if (rows.length > 128) return [{ startedAt: null, endedAt: null }]
  return rows.map((row) => {
    const check = JSON.parse(row.body ?? "null") as RunnerCheckReceipt | null
    return check ? checkSpan(check) : { startedAt: null, endedAt: null }
  })
}

export function measurementUnchanged(
  repository: TaskRepository,
  projectKey: string,
  input: SourceInput,
  measurement: string,
) {
  if (input.marketStamp === undefined) return false
  return Boolean(
    repository.read((db) =>
      db
        .query(
          `SELECT 1 FROM gambit_economic_current c JOIN gambit_economic_sources s ON s.sequence=c.sequence
     WHERE c.project_key=? AND c.operation_key=?
       AND json_extract(s.source_json,'$.input.marketStamp')=?
       AND json_extract(s.source_json,'$.source.measurement')=?`,
        )
        .get(projectKey, input.operation.id, input.marketStamp!, measurement),
    ),
  )
}

async function measureSource(
  repository: TaskRepository,
  input: SourceInput,
  readIndex: ManagedUsageIndexReader,
  signal: AbortSignal,
): Promise<OperationValue> {
  const span = input.inventorySpan
  const setup = span === undefined || span === null ? null : activeSpanUnion([span])
  if (input.noInference)
    return {
      money: 0,
      effort: setup,
      source: {
        operation: input.operation,
        measurement: fingerprint(input),
        issues: [],
        coverage: null,
        prices: [],
        calls: [],
        checks: [],
        effortBasis:
          "Owning receipts prove no native creation was attempted; inventory execution span only.",
      },
    }
  const read = repository.read((db) =>
    readOwnedOperation(db, repository.projectDirectory, input.operation),
  )
  const value = await valueOwnedOperation(read, readIndex, signal)
  if (input.category !== "work") return { ...value, effort: sumMeasured([value.effort, setup]) }
  const checks = repository.read((db) => checkSpans(db, input.operation.id.slice("worker:".length)))
  const effort =
    value.effort === null
      ? null
      : activeSpanUnion([
          ...read.messages.filter((message) => message.type === "assistant"),
          ...checks,
        ])
  return { ...value, effort, source: { ...value.source, checks } }
}

function workerInputs(db: Database, taskID: string) {
  return db
    .query<
      {
        rowid: number
        id: string
        session_id: string
        message_id: string
        state: string
        created: number
        policy: string
        workspace: string
      },
      [string]
    >(
      `SELECT a.rowid,a.id,a.session_id,a.message_id,a.state,a.policy,a.workspace,
      (EXISTS(SELECT 1 FROM runner_effects e WHERE e.attempt_id=a.id AND e.kind='session'
       AND e.state='completed' AND json_extract(e.payload,'$.sessionID')=a.session_id)
       AND NOT EXISTS(SELECT 1 FROM runner_attempts b WHERE b.session_id=a.session_id AND b.id<>a.id))
       AS created
     FROM runner_attempts a WHERE a.task_id=? ORDER BY a.rowid LIMIT 32`,
    )
    .all(taskID)
}

export async function refreshWorkSources(
  repository: TaskRepository,
  projectKey: string,
  taskID: string,
  readIndex: ManagedUsageIndexReader,
  signal: AbortSignal,
  at: number,
) {
  const rows = repository.read((db) => workerInputs(db, taskID))
  for (const row of rows) {
    const input: SourceInput = {
      operation: {
        id: `worker:${row.id}`,
        sessionID: row.session_id,
        inputID: row.message_id,
        directory: row.workspace,
        creationConfirmed: row.created === 1,
        settled: ["accepted", "failed", "cancelled", "exhausted"].includes(row.state),
        route: operationRoute(
          JSON.stringify((JSON.parse(row.policy) as { model?: unknown }).model ?? null),
        ),
      },
      taskID,
      category: "work",
    }
    saveSource(
      repository,
      projectKey,
      input,
      await measureSource(repository, input, readIndex, signal),
      at,
    )
  }
}

export async function refreshBuilderSources(
  repository: TaskRepository,
  projectKey: string,
  readIndex: ManagedUsageIndexReader,
  signal: AbortSignal,
  at: number,
  after = 0,
  marketStamp?: string,
) {
  const limit = 8
  const rows = repository.read((db) =>
    db
      .query<
        {
          rowid: number
          id: string
          session_id: string
          message_id: string
          purpose: "initialize" | "review"
          state: string
          attempted: number
          created: number
          setup: string | null
          route_json: string
          workspace_directory: string
          parent_session_id: string
        },
        [string, number, number]
      >(
        `SELECT r.rowid,r.id,r.session_id,r.message_id,r.purpose,r.state,r.route_json,i.workspace_directory,r.parent_session_id,
       EXISTS(SELECT 1 FROM gambit_run_transitions t WHERE t.run_id=r.id AND t.to_state='creating') AS attempted,
       EXISTS(SELECT 1 FROM gambit_run_transitions t WHERE t.run_id=r.id AND t.to_state='running') AS created,
       (SELECT json_extract(t.evidence_json,'$.inventorySpan') FROM gambit_run_transitions t
        WHERE t.run_id=r.id AND t.from_state IS NULL ORDER BY t.sequence LIMIT 1) AS setup
       FROM gambit_builder_runs r JOIN gambit_inventories i ON i.id=r.inventory_id
       WHERE r.project_key=? AND r.rowid>? ORDER BY r.rowid LIMIT ?`,
      )
      .all(projectKey, after, limit + 1),
  )
  const parents = new Set<string>()
  for (const row of rows.slice(0, limit)) {
    if (row.attempted) parents.add(row.parent_session_id)
    const settled = ["completed", "failed", "cancelled", "partial", "deferred-no-parent"].includes(
      row.state,
    )
    const input: SourceInput = {
      operation: {
        id: `builder:${row.id}`,
        sessionID: row.session_id,
        inputID: row.message_id,
        directory: row.workspace_directory,
        creationConfirmed: row.created === 1,
        settled,
        route: operationRoute(row.route_json),
      },
      taskID: null,
      category: row.purpose === "initialize" ? "initialization" : "review",
      noInference: settled && row.attempted === 0,
      inventorySpan: row.setup ? (JSON.parse(row.setup) as SourceInput["inventorySpan"]) : null,
      ...(marketStamp === undefined ? {} : { marketStamp }),
    }
    if (!input.noInference) {
      const read = repository.read((db) =>
        readOwnedOperation(db, repository.projectDirectory, input.operation),
      )
      if (measurementUnchanged(repository, projectKey, input, read.source)) continue
      const value = await valueOwnedOperation(read, readIndex, signal)
      const setup = input.inventorySpan ? activeSpanUnion([input.inventorySpan]) : null
      saveSource(
        repository,
        projectKey,
        input,
        { ...value, effort: sumMeasured([value.effort, setup]) },
        at,
      )
      continue
    }
    saveSource(
      repository,
      projectKey,
      input,
      await measureSource(repository, input, readIndex, signal),
      at,
    )
  }
  return { parents, next: rows.length > limit ? rows[limit - 1]!.rowid : 0 }
}
