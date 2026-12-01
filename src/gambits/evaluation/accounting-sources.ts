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
  const source = { input, ...value }
  const key = fingerprint(JSON.parse(JSON.stringify(source)))
  repository.atomic((db) => {
    const previous = db
      .query<{ source_key: string }, [string, string]>(
        `SELECT s.source_key FROM gambit_economic_current c
         JOIN gambit_economic_sources s ON s.sequence=c.sequence
         WHERE c.project_key=? AND c.operation_key=?`,
      )
      .get(projectKey, input.operation.id)
    if (previous?.source_key === key) return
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
      JSON.stringify(source),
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
  let after = 0
  const spans: Array<{ startedAt: number | null; endedAt: number | null }> = []
  for (;;) {
    const rows = db
      .query<{ sequence: number; body: string | null }, [string, number]>(
        `SELECT sequence,body FROM (
          SELECT 2*rowid AS sequence,body FROM runner_evidence
           WHERE attempt_id=?1 AND kind='verification'
          UNION ALL
          SELECT 2*rowid+1 AS sequence,json_extract(receipt,'$.check') AS body FROM runner_effects
           WHERE attempt_id=?1 AND (kind='mechanical-fix' OR kind LIKE 'verify:%')
        ) WHERE sequence>?2 ORDER BY sequence LIMIT 100`,
      )
      .all(attemptID, after)
    for (const row of rows) {
      const check = JSON.parse(row.body ?? "null") as RunnerCheckReceipt | null
      spans.push(check ? checkSpan(check) : { startedAt: null, endedAt: null })
      if (spans.length > 10000) return [{ startedAt: null, endedAt: null }]
    }
    if (rows.length < 100) return spans
    after = rows.at(-1)!.sequence
  }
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

function workerInputs(db: Database, taskID: string, after: number) {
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
      [string, number]
    >(
      `SELECT a.rowid,a.id,a.session_id,a.message_id,a.state,a.policy,a.workspace,
      (EXISTS(SELECT 1 FROM runner_effects e WHERE e.attempt_id=a.id AND e.kind='session'
       AND e.state='completed' AND json_extract(e.payload,'$.sessionID')=a.session_id)
       AND NOT EXISTS(SELECT 1 FROM runner_attempts b WHERE b.session_id=a.session_id AND b.id<>a.id))
       AS created
     FROM runner_attempts a WHERE a.task_id=? AND a.rowid>? ORDER BY a.rowid LIMIT 100`,
    )
    .all(taskID, after)
}

export async function refreshWorkSources(
  repository: TaskRepository,
  projectKey: string,
  taskID: string,
  readIndex: ManagedUsageIndexReader,
  signal: AbortSignal,
  at: number,
) {
  let after = 0
  for (;;) {
    const rows = repository.read((db) => workerInputs(db, taskID, after))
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
    if (rows.length < 100) return
    after = rows.at(-1)!.rowid
  }
}

export async function refreshBuilderSources(
  repository: TaskRepository,
  projectKey: string,
  readIndex: ManagedUsageIndexReader,
  signal: AbortSignal,
  at: number,
) {
  let after = 0
  for (;;) {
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
          },
          [string, number]
        >(
          `SELECT r.rowid,r.id,r.session_id,r.message_id,r.purpose,r.state,r.route_json,i.workspace_directory,
       EXISTS(SELECT 1 FROM gambit_run_transitions t WHERE t.run_id=r.id AND t.to_state='creating') AS attempted,
       EXISTS(SELECT 1 FROM gambit_run_transitions t WHERE t.run_id=r.id AND t.to_state='running') AS created,
       (SELECT json_extract(t.evidence_json,'$.inventorySpan') FROM gambit_run_transitions t
        WHERE t.run_id=r.id AND t.from_state IS NULL ORDER BY t.sequence LIMIT 1) AS setup
       FROM gambit_builder_runs r JOIN gambit_inventories i ON i.id=r.inventory_id
       WHERE r.project_key=? AND r.rowid>? ORDER BY r.rowid LIMIT 100`,
        )
        .all(projectKey, after),
    )
    for (const row of rows) {
      const settled = [
        "completed",
        "failed",
        "cancelled",
        "partial",
        "deferred-no-parent",
      ].includes(row.state)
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
      }
      saveSource(
        repository,
        projectKey,
        input,
        await measureSource(repository, input, readIndex, signal),
        at,
      )
    }
    if (rows.length < 100) return
    after = rows.at(-1)!.rowid
  }
}
