import type { Database } from "bun:sqlite"
import { checkResourcesSettled, type RunnerCheckReceipt } from "../../runner/artifacts.ts"
import { activeSpanUnion } from "../../trajectory/operation-effort.ts"
import { fingerprint } from "../../identity.ts"
import type { OperationValue } from "../../models/operation-valuation.ts"
import type { SourceInput } from "./accounting-sources.ts"

type GraphRow = {
  id: string
  plan_id: string
  workspace: string | null
  artifact: string | null
  receipt: string | null
  membership: string | null
  participants: number
  observed: number
}

function graphRows(db: Database, taskID: string, projectKey: string) {
  return db
    .query<GraphRow, [string, string]>(
      `WITH graph AS (
       SELECT e.rowid AS position,e.id,e.plan_id,
         json_extract(e.payload,'$.workspace') AS workspace,
         json_extract(e.payload,'$.artifact') AS artifact,
         json_extract(e.receipt,'$.check') AS receipt,
         COALESCE(json_extract(e.payload,'$.participantTaskIDs'),(
           SELECT CASE WHEN COUNT(*)=1 THEN json_array(?1) END
           FROM runner_nodes n WHERE n.plan_id=e.plan_id
         )) AS membership
       FROM runner_nodes n JOIN runner_effects e ON e.plan_id=n.plan_id
       WHERE n.task_id=?1 AND e.kind LIKE 'graph-verify:%'
     )
     SELECT g.id,g.plan_id,g.workspace,g.artifact,g.receipt,g.membership,
       json_array_length(g.membership) AS participants,
       (SELECT COUNT(DISTINCT member.value) FROM json_each(g.membership) member
        WHERE EXISTS(SELECT 1 FROM gambit_deliveries d WHERE d.task_id=member.value
          AND d.project_key=?2 AND json_extract(d.receipt_json,'$.planID')=g.plan_id)) AS observed
     FROM graph g WHERE g.membership IS NULL OR EXISTS(
       SELECT 1 FROM json_each(g.membership) WHERE value=?1)
     ORDER BY g.position LIMIT 129`,
    )
    .all(taskID, projectKey)
}

function checkSpan(row: GraphRow) {
  const receipt = JSON.parse(row.receipt ?? "null") as RunnerCheckReceipt | null
  if (
    !receipt ||
    !row.workspace ||
    receipt.artifact !== row.artifact ||
    !checkResourcesSettled(receipt) ||
    receipt.phasesComplete === false
  )
    return { startedAt: null, endedAt: null }
  return { startedAt: receipt.startedAt ?? null, endedAt: receipt.endedAt ?? null }
}

function graphValue(rows: GraphRow[], input: SourceInput): OperationValue {
  const spans = rows.map(checkSpan)
  const group = Map.groupBy(
    rows.map((row, i) => ({ row, span: spans[i]! })),
    ({ row }) => `${row.plan_id}\0${row.workspace}`,
  )
  let effort: number | null = rows.length > 128 ? null : 0
  for (const checks of group.values()) {
    if (effort === null) break
    const share = graphShare(checks)
    effort = share === null ? null : effort + share
  }
  return {
    money: 0,
    effort,
    source: {
      operation: input.operation,
      measurement: fingerprint(rows),
      issues: effort === null ? ["Incomplete graph execution or participant coverage."] : [],
      coverage: null,
      prices: [],
      calls: [],
      checks: spans,
      effortBasis:
        "Runner graph receipt spans unioned per workspace; equal disjoint allocation over observed task units.",
    },
  }
}

function graphShare(checks: Array<{ row: GraphRow; span: ReturnType<typeof checkSpan> }>) {
  const partitions = Map.groupBy(checks, ({ row }) => row.membership)
  const measured = activeSpanUnion(checks.map(({ span }) => span))
  if (measured === null) return null
  let spent = 0
  let allocated = 0
  for (const group of partitions.values()) {
    const { participants, observed } = group[0]!.row
    if (!observed || participants !== observed) return null
    const span = activeSpanUnion(group.map(({ span }) => span))!
    spent += span
    allocated += span / observed
  }
  // Overlap across different participant sets has no disjoint attribution.
  return spent === measured ? allocated : null
}

export function graphSource(db: Database, taskID: string, projectKey: string) {
  const rows = graphRows(db, taskID, projectKey)
  const input: SourceInput = {
    operation: {
      id: `graph:${taskID}`,
      sessionID: "",
      inputID: "",
      directory: "",
      creationConfirmed: false,
      settled: true,
      route: null,
    },
    taskID,
    category: "work",
  }
  return { input, value: graphValue(rows, input) }
}
