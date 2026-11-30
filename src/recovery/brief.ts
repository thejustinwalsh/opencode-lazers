import type { Database } from "bun:sqlite"
import { attemptIn } from "../runner/identity-read.ts"
import { readCheckLedger, type CheckEpisode } from "./check-ledger.ts"
import {
  correctionOutcome,
  isCorrection,
  readCheckpoints,
  type Checkpoint,
  type CorrectionOutcome,
} from "./corrections.ts"
import { openConcerns } from "./detector.ts"
import { durationLabel, readWorkerTime, tokenLabel, type WorkerTime } from "./trajectory-facts.ts"

/** A check the runtime ran for the task and the last result that failed. */
export type FailingCheck = { id: string; command: string; exitCode: number | null; output: string }

/** A command the worker ran that fails now, with no pass after its first failure. */
export type FailingCommand = {
  command: string
  workdir: string
  failedRuns: number
  totalFailedRuns: number
  trend: CheckEpisode["trend"]
  exitCode: number | null
  failingTests: string[]
  firstFailedAt: string | null
  lastFailedAt: string
  lastPassedAt: string | null
  output: string
  /** Where the recorded run is: `lz-inspect-trajectory` of the attempt. */
  evidence: { attemptID: string; sequence: number }
}

export type CorrectionRecord = {
  requestID: string
  attemptID: string
  requestedAt: string
  guidance: string | null
  check: string | null
  delivery: Checkpoint["delivery"]
  seenAt: string | null
  answered: boolean
  result: CorrectionOutcome["state"]
}

/** The worker's own words; an account, not evidence. */
export type WorkerAccount = {
  requestID: string
  at: string
  completed: string
  attempted: string[]
  currentBlockers: string[]
  nextApproach: string
}

export type RecoveryBrief = {
  planID: string
  taskID: string
  attemptID: string | null
  objective: string
  route: string | null
  workerTime: WorkerTime
  usage: {
    attempts: number
    tokens: number | null
    toolCalls: number
    input: number
    output: number
    cacheRead: number
  }
  /** Failing with no pass since, the most repeated first. */
  failingCommands: FailingCommand[]
  /** Commands that failed once and were not run again. */
  failedOnce: number
  failingChecks: FailingCheck[]
  /** Files edited since the newest correction was seen; since the task began when there is none. */
  edited: string[]
  corrections: CorrectionRecord[]
  /** Checkpoints that were not corrections: status requests, and those from before intents. */
  statusRequests: number
  unclassified: number
  account: WorkerAccount | null
  concerns: string[]
  /** Task advice is guidance before or beside the work; it is never a correction. */
  adviceRevisions: number
}

const OUTPUT_TAIL = 600
const iso = (at: number) => new Date(at).toISOString()

/** Checks the runtime ran for the task whose latest result failed; only the tail of their output. */
function readFailingChecks(db: Database, taskID: string): FailingCheck[] {
  const latest = new Map<string, FailingCheck>()
  let cursor = 0
  for (;;) {
    const rows = db
      .query<
        {
          row: number
          id: string
          command: string
          exit: number | null
          err: string | null
          out: string | null
        },
        [number, number, string, number]
      >(
        `SELECT rowid AS row,json_extract(body,'$.id') AS id,json_extract(body,'$.command') AS command,
                json_extract(body,'$.exitCode') AS exit,substr(json_extract(body,'$.stderr'),?) AS err,
                substr(json_extract(body,'$.stdout'),?) AS out
           FROM runner_evidence
          WHERE attempt_id IN (SELECT id FROM runner_attempts WHERE task_id=?)
            AND kind='verification' AND rowid>? ORDER BY rowid LIMIT 64`,
      )
      .all(-OUTPUT_TAIL, -OUTPUT_TAIL, taskID, cursor)
    for (const row of rows)
      if (row.exit === 0) latest.delete(row.id)
      else
        latest.set(row.id, {
          id: row.id,
          command: row.command,
          exitCode: row.exit,
          output: `${row.err ?? ""}\n${row.out ?? ""}`.trim().slice(-OUTPUT_TAIL),
        })
    if (rows.length < 64) break
    cursor = rows.at(-1)!.row
  }
  return [...latest.values()]
}

function failingCommand(episode: CheckEpisode): FailingCommand {
  const last = episode.lastFailure!
  return {
    command: episode.command,
    workdir: episode.workdir,
    failedRuns: episode.failedRuns,
    totalFailedRuns: episode.totalFailedRuns,
    trend: episode.trend,
    exitCode: last.exitCode,
    failingTests: last.failingTests,
    firstFailedAt: episode.firstFailure ? iso(episode.firstFailure.observedAt) : null,
    lastFailedAt: iso(last.observedAt),
    lastPassedAt: episode.lastPass ? iso(episode.lastPass.observedAt) : null,
    output: last.output.trim().slice(-OUTPUT_TAIL),
    evidence: { attemptID: last.attemptID, sequence: last.sequence },
  }
}

function editedSince(
  db: Database,
  projectDirectory: string,
  taskID: string,
  since: number,
): string[] {
  const { paths } = db
    .query<{ paths: string }, [string, string, number]>(
      `SELECT json_group_array(path) AS paths FROM (
         SELECT DISTINCT target.value AS path
           FROM runner_progress, json_each(payload,'$.fileTargets.paths') target
          WHERE project_directory=?
            AND ${attemptIn(db, "SELECT id FROM runner_attempts WHERE task_id=?")} AND kind='tool'
            AND json_extract(payload,'$.fileTargets.operation') IN ('edit','patch')
            AND coalesce(json_extract(payload,'$.status'),'') NOT IN ('failed','not-executed')
            AND at>? AND target.type='text' ORDER BY path)`,
    )
    .get(projectDirectory, taskID, since)!
  return JSON.parse(paths) as string[]
}

function routeOf(policy: string | undefined): string | null {
  if (!policy) return null
  const { agent, model } = JSON.parse(policy) as {
    agent?: string
    model?: { providerID?: string; id?: string; variant?: string }
  }
  const route = [
    agent,
    model?.id && `${model.providerID ? `${model.providerID}/` : ""}${model.id}`,
    model?.variant,
  ].filter(Boolean)
  return route.length ? route.join(" ") : null
}

/** What an Architect needs to judge one task, from existing records only. Read-only. */
export function readRecoveryBrief(
  db: Database,
  projectDirectory: string,
  task: { planID: string; taskID: string },
  now: number,
): RecoveryBrief {
  const { planID, taskID } = task
  const last = db
    .query<{ id: string; policy: string }, [string, string]>(
      `SELECT a.id,a.policy FROM runner_attempts a JOIN runner_plans p ON p.id=a.plan_id
        WHERE a.task_id=? AND p.project_directory=?
        ORDER BY a.started_at DESC,a.number DESC LIMIT 1`,
    )
    .get(taskID, projectDirectory)
  const totals = db
    .query<{ attempts: number; tokens: number | null; tools: number | null }, [string, string]>(
      `SELECT count(*) AS attempts,sum(a.token_count) AS tokens,sum(a.tool_count) AS tools
         FROM runner_attempts a JOIN runner_plans p ON p.id=a.plan_id
        WHERE a.task_id=? AND p.project_directory=?`,
    )
    .get(taskID, projectDirectory)!
  const used = db
    .query<{ input: number | null; output: number | null; cache: number | null }, [string, string]>(
      `SELECT sum(json_extract(payload,'$.usage.input')) AS input,
              sum(json_extract(payload,'$.usage.output')) AS output,
              sum(json_extract(payload,'$.usage.cacheRead')) AS cache
         FROM runner_progress
        WHERE project_directory=?
          AND ${attemptIn(db, "SELECT id FROM runner_attempts WHERE task_id=?")} AND kind='step'`,
    )
    .get(projectDirectory, taskID)
  const episodes = readCheckLedger(db, projectDirectory, taskID)
  const failing = episodes
    .filter((episode) => episode.failedRuns > 0)
    .toSorted((a, b) => b.failedRuns - a.failedRuns)
  const checkpoints = readCheckpoints(db, projectDirectory, taskID)
  const corrections = checkpoints.filter(isCorrection)
  const answered = checkpoints
    .flatMap((checkpoint) => checkpoint.response ?? [])
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
    .at(-1)
  const lastSeen = Math.max(0, ...corrections.map((correction) => correction.seenAt ?? 0))
  const hasAdvice = db
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_advice'")
    .get()
  return {
    planID,
    taskID,
    attemptID: last?.id ?? null,
    objective:
      db
        .query<{ objective: string }, [string]>(
          "SELECT json_extract(body,'$.proposal.objective') AS objective FROM tasks WHERE id=?",
        )
        .get(taskID)?.objective ?? "",
    route: routeOf(last?.policy),
    workerTime: readWorkerTime(db, projectDirectory, taskID, now),
    usage: {
      attempts: totals.attempts,
      tokens: totals.tokens,
      toolCalls: totals.tools ?? 0,
      input: used?.input ?? 0,
      output: used?.output ?? 0,
      cacheRead: used?.cache ?? 0,
    },
    failingCommands: failing.filter((e) => e.failedRuns > 1).map(failingCommand),
    failedOnce: failing.filter((e) => e.failedRuns === 1).length,
    failingChecks: readFailingChecks(db, taskID),
    edited: editedSince(db, projectDirectory, taskID, lastSeen),
    corrections: corrections.map((checkpoint) => ({
      requestID: checkpoint.command.requestID,
      attemptID: checkpoint.command.source.attemptID,
      requestedAt: checkpoint.command.createdAt,
      guidance: checkpoint.command.guidance ?? null,
      check: checkpoint.command.check?.command ?? null,
      delivery: checkpoint.delivery,
      seenAt: checkpoint.seenAt === null ? null : iso(checkpoint.seenAt),
      answered: checkpoint.response !== null,
      result: correctionOutcome(db, projectDirectory, checkpoint, episodes).state,
    })),
    statusRequests: checkpoints.filter((c) => c.command.intent === "status").length,
    unclassified: checkpoints.filter((c) => c.command.intent === undefined).length,
    account: answered
      ? {
          requestID: answered.requestID,
          at: answered.createdAt,
          completed: answered.completed,
          attempted: answered.attempted,
          currentBlockers: answered.currentBlockers,
          nextApproach: answered.nextApproach,
        }
      : null,
    concerns: openConcerns(db, projectDirectory, { taskID }).map((concern) => concern.reason),
    adviceRevisions: hasAdvice
      ? db
          .query<{ n: number }, [string, string]>(
            "SELECT count(*) AS n FROM task_advice WHERE project_directory=? AND task_id=?",
          )
          .get(projectDirectory, taskID)!.n
      : 0,
  }
}

const RESULT: Record<CorrectionOutcome["state"], string> = {
  unseen: "not seen by the worker yet",
  "no-check": "names no check, so its result is not measured",
  "not-rerun": "seen; its check has not been run since",
  passed: "seen; its check passed since",
  unattempted: "seen; its check failed again, with no change attempted first",
  improved: "seen; its check fails with fewer tests",
  changed: "seen; its check fails differently",
  recurred: "seen; its check failed the same way after a change",
}

const CAUSE: Record<CheckEpisode["trend"], string> = {
  recurring: "same failure",
  improving: "fewer tests failing",
  changed: "different tests failing",
  resolved: "resolved",
  unknown: "trend unknown",
}

const indent = (text: string) => text.split("\n").map((line) => `       ${line}`)

/** The brief as a notice carries it, in order of what decides. Absent facts are left out. */
export function renderRecoveryBrief(brief: RecoveryBrief): string[] {
  const lines: string[] = []
  const { workerTime, usage, account } = brief
  for (const check of brief.failingCommands) {
    const tests = check.failingTests.length
      ? `; failing: ${check.failingTests.slice(0, 6).join(" | ")}${check.failingTests.length > 6 ? ` and ${check.failingTests.length - 6} more` : ""}`
      : ""
    lines.push(
      `Failing: \`${check.command}\` in ${check.workdir}, ${check.failedRuns} run(s) with no pass${check.lastPassedAt ? ` since ${check.lastPassedAt}` : " recorded"}, exit ${check.exitCode}, ${CAUSE[check.trend]}${tests}; progress ${check.evidence.sequence} of attempt ${check.evidence.attemptID}`,
    )
    const output = check.output
    if (output) lines.push(...indent(output))
  }
  if (brief.failedOnce) lines.push(`${brief.failedOnce} other command(s) failed once.`)
  for (const check of brief.failingChecks)
    lines.push(
      `Declared check ${check.id} failed, exit ${check.exitCode}: \`${check.command}\``,
      ...(check.output ? indent(check.output) : []),
    )
  for (const correction of brief.corrections)
    lines.push(
      `Correction ${correction.requestID} (${correction.requestedAt}, ${correction.delivery}${correction.answered ? ", answered" : ", not answered"}): ${RESULT[correction.result]}${correction.check ? `; check \`${correction.check}\`` : ""}`,
      ...(correction.guidance ? indent(correction.guidance) : []),
    )
  if (brief.unclassified)
    lines.push(
      `${brief.unclassified} earlier checkpoint(s) recorded no intent and are not counted as corrections.`,
    )
  if (account)
    lines.push(
      `Worker's account (${account.at}; its own words, compare with the runs above):`,
      ...indent(`Done: ${account.completed}`),
      ...account.attempted.flatMap((item) => indent(`Tried: ${item}`)),
      ...account.currentBlockers.flatMap((item) => indent(`Blocked: ${item}`)),
      ...indent(`Next: ${account.nextApproach}`),
    )
  else if (brief.statusRequests) lines.push("Worker's account: asked for, not given yet.")
  if (brief.edited.length)
    lines.push(
      `Observed edits${brief.corrections.some((c) => c.seenAt) ? " since the last correction was seen" : ""}: ${brief.edited.slice(0, 6).join(", ")}${brief.edited.length > 6 ? ` and ${brief.edited.length - 6} more` : ""} (edit/patch tools; attempts, not progress)`,
    )
  lines.push(
    [
      `Worker time ${durationLabel(workerTime.ms)}${workerTime.excludedWaitMs ? `, without ${durationLabel(workerTime.excludedWaitMs)} of recorded approval waits` : ""}`,
      ...workerTime.limits,
      ...(brief.route ? [`route ${brief.route}`] : []),
      usage.tokens === null
        ? "tokens not measured"
        : `${tokenLabel(usage.tokens)} tokens over ${usage.attempts} attempt(s), cumulative${usage.cacheRead ? `, of which ${tokenLabel(usage.cacheRead)} cached input` : ""}`,
    ].join("; "),
  )
  if (brief.adviceRevisions)
    lines.push(`Task advice: ${brief.adviceRevisions} revision(s); guidance, not corrections.`)
  lines.push(
    `More: ${brief.attemptID ? `lz-inspect-recovery ${brief.attemptID} (full brief and paged history), lz-inspect-trajectory, ` : ""}lz-get-task ${brief.taskID} (outcome and acceptance).`,
  )
  return lines
}
