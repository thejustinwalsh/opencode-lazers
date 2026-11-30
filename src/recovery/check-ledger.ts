import type { Database } from "bun:sqlite"
import { shellParts } from "../runner/test-progress/bun-command.ts"

export type CommandObservation = {
  sequence: number
  attemptID: string
  callID: string
  command: string
  workdir: string
  startedAt: number | null
  completedAt: number | null
  observedAt: number
  exitCode: number | null
  outcome: "passed" | "failed" | "pending" | "unknown"
  failingTests: string[]
  output: string
}

export type CheckEpisode = {
  /** Exact redacted command and workdir, not a display label or a content hash. */
  key: string
  command: string
  workdir: string
  failedRuns: number
  totalFailedRuns: number
  firstFailure: CommandObservation | null
  lastFailure: CommandObservation | null
  lastPass: CommandObservation | null
  latest: CommandObservation
  trend: "recurring" | "improving" | "changed" | "resolved" | "unknown"
}

type Row = {
  seq: number
  attempt_id: string
  call_id: string
  at: number
  command: string
  workdir: string | null
  exit: number | null
  status: string | null
  signal: string | null
  timeout: number | null
  killed: number | null
  started: number | null
  completed: number | null
  observed: number | null
  output: string | null
}

function observation(row: Row, asOf: number): CommandObservation {
  const parts = shellParts(row.command)
  const canMaskFailure = parts.some(
    (part, index) => index % 2 === 1 && ["|", "|&", ";", "||", "&", "\n"].includes(part),
  )
  const outcome =
    row.status === "running" || row.status === "pending"
      ? "pending"
      : row.exit === null ||
          row.signal ||
          row.timeout ||
          row.killed ||
          [126, 127].includes(row.exit) ||
          canMaskFailure ||
          (row.completed ?? row.observed ?? row.at) > asOf
        ? "unknown"
        : row.exit === 0
          ? "passed"
          : "failed"
  const output = row.output ?? ""
  return {
    sequence: row.seq,
    attemptID: row.attempt_id,
    callID: row.call_id,
    command: row.command,
    workdir: row.workdir ?? ".",
    startedAt: row.started,
    completedAt: row.completed,
    observedAt: row.observed ?? row.at,
    exitCode: row.exit,
    outcome,
    output,
    failingTests: [
      ...new Set(
        [...output.matchAll(/^\(fail\) (.+?)(?: \[[\d.]+(?:ms|s)\])?$/gm)].map(
          (match) => match[1]!,
        ),
      ),
    ].sort(),
  }
}

/** Page only command facts; retain one current summary per check, across attempts. */
export function readCheckLedger(
  db: Database,
  projectDirectory: string,
  taskID: string,
  options: { throughSequence?: number; asOf?: number; afterSequence?: number } = {},
): CheckEpisode[] {
  const episodes = new Map<string, CheckEpisode>()
  let cursor = options.afterSequence ?? 0
  const asOf = options.asOf ?? Number.MAX_SAFE_INTEGER
  for (;;) {
    const rows = db
      .query<Row, [string, string, number, number]>(
        `
      SELECT seq,attempt_id,call_id,at,json_extract(payload,'$.command.text') AS command,
        json_extract(payload,'$.command.workdir') AS workdir,json_extract(payload,'$.command.exit') AS exit,
        json_extract(payload,'$.command.status') AS status,json_extract(payload,'$.command.signal') AS signal,
        json_extract(payload,'$.command.timeout') AS timeout,json_extract(payload,'$.command.killed') AS killed,
        json_extract(payload,'$.timing.endpoints.calledAt.at') AS started,
        json_extract(payload,'$.timing.endpoints.completedAt.at') AS completed,
        json_extract(payload,'$.command.observedAt') AS observed,json_extract(payload,'$.content') AS output
      FROM runner_progress WHERE project_directory=? AND task_id=? AND kind='tool'
        AND call_id IS NOT NULL AND json_type(payload,'$.command.text')='text'
        AND seq>? AND seq<=? ORDER BY seq LIMIT 128
    `,
      )
      .all(projectDirectory, taskID, cursor, options.throughSequence ?? Number.MAX_SAFE_INTEGER)
    for (const row of rows) {
      const next = observation(row, asOf)
      if (next.startedAt !== null && next.startedAt > asOf) continue
      const key = JSON.stringify([next.command, next.workdir])
      const entry = episodes.get(key) ?? {
        key,
        command: next.command,
        workdir: next.workdir,
        failedRuns: 0,
        totalFailedRuns: 0,
        firstFailure: null,
        lastFailure: null,
        lastPass: null,
        latest: next,
        trend: "unknown" as const,
      }
      entry.latest = next
      if (next.outcome === "passed") {
        entry.failedRuns = 0
        entry.firstFailure = null
        entry.lastPass = next
        entry.trend = "resolved"
      } else if (next.outcome === "failed") {
        const previous = entry.lastFailure
        const currentTests = next.failingTests
        const previousTests = previous?.failingTests ?? []
        entry.trend =
          previous && entry.failedRuns > 0
            ? currentTests.length &&
              previousTests.length &&
              currentTests.every((test) => previousTests.includes(test)) &&
              currentTests.length < previousTests.length
              ? "improving"
              : currentTests.length &&
                  previousTests.length &&
                  JSON.stringify(currentTests) !== JSON.stringify(previousTests)
                ? "changed"
                : "recurring"
            : "unknown"
        entry.failedRuns++
        entry.totalFailedRuns++
        entry.firstFailure ??= next
        entry.lastFailure = next
      }
      episodes.set(key, entry)
    }
    if (rows.length < 128) break
    cursor = rows.at(-1)!.seq
  }
  return [...episodes.values()].sort((a, b) => b.latest.sequence - a.latest.sequence)
}
