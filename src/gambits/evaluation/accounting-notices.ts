import type { Database } from "bun:sqlite"
import { outcomeBinding, parseOutcomeOwnership } from "../../runner/inbox.ts"

type Notice = {
  id: string
  session_id: string
  plan_id: string
  message_id: string
  state: string
  metadata: string | null
  receipt: string | null
  moved: number
  shared: number
}

function carrierBinding(row: Notice, notices: Map<string, Notice>, project: string) {
  const owner = parseOutcomeOwnership(JSON.parse(row.metadata ?? "null"))
  const receipt = JSON.parse(row.receipt ?? "null") as {
    kind?: string
    sessionID?: string
    coalescedOutboxIDs?: string[]
  } | null
  if (
    receipt?.kind !== "host-admitted" ||
    receipt.sessionID !== row.session_id ||
    !Array.isArray(receipt.coalescedOutboxIDs) ||
    !receipt.coalescedOutboxIDs.includes(row.id) ||
    !receipt.coalescedOutboxIDs.every((id) => notices.get(id)?.plan_id === row.plan_id) ||
    owner?.lazersOutboxID !== row.id ||
    owner.lazersPlanID !== row.plan_id ||
    owner.lazersProjectDirectory !== project ||
    owner.lazersSessionID !== row.session_id
  )
    return null
  return outcomeBinding(row.message_id, owner)
}

function noticeCarrier(row: Notice, notices: Map<string, Notice>) {
  if (row.state !== "delivered" || row.moved || row.shared) return null
  const receipt = JSON.parse(row.receipt ?? "null") as {
    kind?: string
    byOutboxID?: string
  } | null
  if (receipt?.kind === "host-admitted") return row
  const carrier = notices.get(receipt?.byOutboxID ?? "")
  return receipt?.kind === "merged-into-notice" &&
    carrier?.state === "delivered" &&
    carrier.plan_id === row.plan_id &&
    carrier.session_id === row.session_id &&
    !carrier.moved &&
    !carrier.shared
    ? carrier
    : null
}

/** A notice can wake inference on a different Architect from the native child's
 * parent. Only the journal's exact, exclusively task-owned carrier can extend
 * a report-only session's admission. Pending/retargeted/mixed history is unknown.
 */
export function taskNoticeBindings(db: Database, taskID: string, project: string) {
  const rows = db
    .query<Notice, [string]>(
      `SELECT o.id,o.session_id,o.plan_id,o.message_id,o.state,o.metadata,
         (SELECT body FROM runner_outbox_receipts r WHERE r.outbox_id=o.id
           AND r.kind IN ('host-admitted','merged-into-notice')
           ORDER BY r.seq DESC LIMIT 1) AS receipt,
         EXISTS(SELECT 1 FROM runner_outbox_receipts r WHERE r.outbox_id=o.id
           AND r.kind IN ('owner-retargeted-queued-notice','retired-session-cleaned')) AS moved,
         EXISTS(SELECT 1 FROM runner_nodes n WHERE n.plan_id=o.plan_id AND n.task_id<>?1) AS shared
       FROM runner_nodes n JOIN runner_outbox o ON o.plan_id=n.plan_id
       WHERE n.task_id=?1 ORDER BY o.rowid LIMIT 10001`,
    )
    .all(taskID)
  const targets = new Map<string, Set<string>>()
  if (rows.length > 10000) return { targets, unresolved: true }
  const notices = new Map(rows.map((row) => [row.id, row]))
  let unresolved = false
  for (const row of rows) {
    const carrier = noticeCarrier(row, notices)
    const binding = carrier && carrierBinding(carrier, notices, project)
    if (!carrier || !binding) {
      unresolved = true
      continue
    }
    let bindings = targets.get(carrier.session_id)
    if (!bindings) targets.set(carrier.session_id, (bindings = new Set()))
    bindings.add(binding)
  }
  return { targets, unresolved }
}

export function reportSourceIncludesNotices(
  db: Database,
  projectKey: string,
  taskID: string,
  sessionID: string,
  bindings: Set<string>,
) {
  const source = db
    .query<{ outcomes: string | null }, [string, string]>(
      `SELECT json_extract(s.source_json,'$.input.operation.reportOutcomes') AS outcomes
       FROM gambit_economic_current c JOIN gambit_economic_sources s ON s.sequence=c.sequence
       WHERE c.project_key=? AND c.operation_key=?`,
    )
    .get(projectKey, `worker-reports:${taskID}:${sessionID}`)
  const measured = new Set<string>(JSON.parse(source?.outcomes ?? "[]"))
  return bindings.size === measured.size && [...bindings].every((binding) => measured.has(binding))
}
