import type { DemoRow } from "./stream-answers.ts"
import { attemptID, callID, planID, sessionOf, transitions, when } from "./trajectory-answers.ts"
import type { TrajectoryData } from "./trajectory-answers.ts"

const eventRow = (row: DemoRow): DemoRow => ({ sort_key: String(row.ref), ...row, sort_at: row.at })

function eventRows(data: TrajectoryData): DemoRow[] {
  const plan = planID(data, data.task.plan)
  const rows: DemoRow[] = []
  let sequence = 0
  for (const step of transitions(data))
    rows.push(
      eventRow({
        ref: `tr:${++sequence}`,
        kind: "transition",
        at: when(step.at),
        plan_id: plan,
        attempt_id: step.attempt ? attemptID(step.attempt) : null,
        event: step.event,
        from_state: step.from,
        to_state: step.to,
        detail: { event: { id: `tr:${sequence}`, kind: "runner-transition", reason: step.reason } },
      }),
    )
  for (const check of data.checks) {
    const at = when(check.end ?? check.start)
    rows.push(
      eventRow({
        ref: `tr:check-${check.id}-${check.attempt}`,
        kind: "check",
        at,
        plan_id: plan,
        attempt_id: attemptID(check.attempt),
        event: check.id,
        status: check.result,
        to_state: check.end === null ? "running" : "completed",
        started_at: when(check.start),
        ended_at: check.end === null ? null : when(check.end),
        detail: {
          event: { id: `tr:check-${check.id}-${check.attempt}`, kind: "verification", at },
          check: {
            id: check.id,
            scope: "attempt",
            attemptID: attemptID(check.attempt),
            state: check.end === null ? "running" : "completed",
            result: check.result,
            command: check.command,
            startedAt: when(check.start),
            endedAt: check.end === null ? null : when(check.end),
            timingBasis: "verification receipt",
            exitCode: check.exit ?? null,
            timedOut: check.end === null ? null : false,
            unchanged: check.end === null ? null : false,
            stdout: check.stdout ?? null,
            stderr: check.stderr ?? null,
            error: null,
          },
        },
      }),
    )
  }
  for (const call of data.calls)
    rows.push(
      eventRow({
        ref: `call:${call.key}`,
        kind: "tool",
        at: when(call.at),
        plan_id: plan,
        attempt_id: attemptID(call.attempt),
        session_id: sessionOf(call.attempt),
        message_id: sessionOf(call.attempt),
        call_id: callID(call),
        status: call.status,
        tool: call.tool,
        completed_at: when(call.at + call.s),
      }),
    )
  return rows
}

/** The bounded native page used by the Rune panel and the browser playground. */
export function nativeTrajectoryRows(data: TrajectoryData) {
  return eventRows(data)
    .sort(
      (a, b) => Number(a.at ?? 0) - Number(b.at ?? 0) || String(a.ref).localeCompare(String(b.ref)),
    )
    .map((row) => ({
      id: String(row.ref),
      at: row.at === null || row.at === undefined ? null : Number(row.at),
      kind: String(row.kind ?? "event"),
      event: row.event === undefined ? null : String(row.event),
      status: row.status === undefined ? null : String(row.status),
      tool: row.tool === undefined ? null : String(row.tool),
      sessionID: row.session_id === undefined ? null : String(row.session_id),
      attemptID:
        row.attempt_id === undefined || row.attempt_id === null ? null : String(row.attempt_id),
      planID: row.plan_id === undefined || row.plan_id === null ? null : String(row.plan_id),
      from: row.from_state === undefined || row.from_state === null ? null : String(row.from_state),
      to: row.to_state === undefined || row.to_state === null ? null : String(row.to_state),
      title: row.event === undefined ? String(row.tool ?? row.kind ?? "Event") : String(row.event),
      route: null,
      startedAt:
        row.started_at === undefined || row.started_at === null ? null : Number(row.started_at),
      endedAt:
        row.ended_at !== undefined && row.ended_at !== null
          ? Number(row.ended_at)
          : row.completed_at !== undefined && row.completed_at !== null
            ? Number(row.completed_at)
            : null,
      inputTokens: null,
      outputTokens: null,
      errorType: ["error", "failed"].includes(String(row.status)) ? "command-failed" : null,
      fileTargets: null,
    }))
}
