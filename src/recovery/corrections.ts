import type { Database } from "bun:sqlite"
import { attemptIn, planIn } from "../runner/identity-read.ts"
import { readCheckLedger, type CheckEpisode, type CommandObservation } from "./check-ledger.ts"
import { checkConcernID } from "./concern-id.ts"
import type {
  RecoveryCheckpointRecord,
  RecoveryCheckpointResponseRecord,
} from "./handoff/schema.ts"

/** One checkpoint of a task, with what became of its message. */
export type Checkpoint = {
  command: RecoveryCheckpointRecord
  delivery: "prepared" | "admitted" | "unknown"
  /** When the worker's step that had the message in context began; null until it was observed. */
  seenAt: number | null
  response: RecoveryCheckpointResponseRecord | null
}

/** Every checkpoint of a task in the order requested, whichever attempt it was sent to. */
export function readCheckpoints(
  db: Database,
  projectDirectory: string,
  taskID: string,
): Checkpoint[] {
  const exists = db
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recovery_checkpoint_commands'")
    .get()
  if (!exists) return []
  const checkpoints: Checkpoint[] = []
  let cursor = 0
  for (;;) {
    const rows = db
      .query<
        {
          row: number
          command: string
          state: string
          consumption: string | null
          response: string | null
        },
        [string, string, number]
      >(
        `SELECT c.rowid AS row,c.payload AS command,d.state,s.payload AS consumption,
                r.payload AS response
           FROM recovery_checkpoint_commands c
           JOIN recovery_checkpoint_delivery d
             ON d.project_directory=c.project_directory AND d.request_id=c.request_id
           LEFT JOIN recovery_checkpoint_consumptions s
             ON s.project_directory=c.project_directory AND s.request_id=c.request_id
           LEFT JOIN recovery_checkpoint_responses r
             ON r.project_directory=c.project_directory AND r.request_id=c.request_id
          WHERE c.project_directory=? AND c.task_id=? AND c.rowid>? ORDER BY c.rowid LIMIT 64`,
      )
      .all(projectDirectory, taskID, cursor)
    for (const row of rows) {
      const seen = row.consumption
        ? (JSON.parse(row.consumption) as { observedAt?: string; createdAt: string })
        : null
      checkpoints.push({
        command: JSON.parse(row.command) as RecoveryCheckpointRecord,
        delivery: row.state as Checkpoint["delivery"],
        seenAt: seen ? Date.parse(seen.observedAt ?? seen.createdAt) : null,
        response: row.response
          ? (JSON.parse(row.response) as RecoveryCheckpointResponseRecord)
          : null,
      })
    }
    if (rows.length < 64) return checkpoints
    cursor = rows.at(-1)!.row
  }
}

/** A status request or a checkpoint from before intents is never a correction. */
export const isCorrection = (checkpoint: Checkpoint) =>
  checkpoint.command.requestedBy.role === "architect" && checkpoint.command.intent === "correction"

/**
 * What the recorded check runs say about one correction. `recurred` is the only state that asks
 * for an assessment; the others are facts for the Architect.
 */
export type CorrectionOutcome =
  | { state: "unseen" | "no-check" | "not-rerun" }
  | { state: "passed"; episode: CheckEpisode; run: CommandObservation }
  | {
      /**
       * `unattempted`: failed again, but nothing was changed first. `improved` and `changed`: the
       * failing tests it names are fewer, or others. `recurred`: the same failure after a change.
       */
      state: "unattempted" | "improved" | "changed" | "recurred"
      episode: CheckEpisode
      run: CommandObservation
      before: CommandObservation | null
    }

/** The episode a correction names: its own check, or the check its concern is about. */
function correctedEpisode(
  episodes: readonly CheckEpisode[],
  command: RecoveryCheckpointRecord,
): CheckEpisode | undefined {
  const { check } = command
  if (!check)
    return episodes.find(
      (episode) => checkConcernID(command.source.taskID, episode.key) === command.concernID,
    )
  return episodes.find(
    (episode) =>
      episode.command === check.command &&
      (check.workdir === undefined || episode.workdir === check.workdir),
  )
}

/** An edit the worker made, or a turn it finished, in the open interval. */
function changeAttempted(
  db: Database,
  projectDirectory: string,
  command: RecoveryCheckpointRecord,
  from: number,
  until: number,
): boolean {
  const attempts = "SELECT id FROM runner_attempts WHERE task_id=?"
  const { taskID } = command.source
  const edited = db
    .query(
      `SELECT 1 FROM runner_progress
        WHERE project_directory=? AND ${attemptIn(db, attempts)} AND kind='tool'
          AND (json_extract(payload,'$.tool') IN ('edit','write','patch','multiedit')
               OR json_extract(payload,'$.fileTargets.operation') IN ('edit','patch'))
          AND coalesce(json_extract(payload,'$.status'),'') NOT IN ('failed','not-executed')
          AND coalesce(json_extract(payload,'$.timing.endpoints.calledAt.at'),at) > ?
          AND coalesce(json_extract(payload,'$.timing.endpoints.calledAt.at'),at) < ? LIMIT 1`,
    )
    .get(projectDirectory, taskID, from, until)
  if (edited) return true
  return Boolean(
    db
      .query(
        `SELECT 1 FROM runner_transitions
          WHERE ${planIn(db, "runner_transitions", "SELECT plan_id FROM runner_attempts WHERE task_id=?")}
            AND task_id=? AND event='WORKER_STOPPED'
            AND json_extract(payload,'$.outcome')='succeeded'
            AND created_at>? AND created_at<? LIMIT 1`,
      )
      .get(taskID, taskID, from, until),
  )
}

export function correctionOutcome(
  db: Database,
  projectDirectory: string,
  checkpoint: Checkpoint,
  episodes: readonly CheckEpisode[],
): CorrectionOutcome {
  const { seenAt, command } = checkpoint
  if (seenAt === null) return { state: "unseen" }
  const episode = correctedEpisode(episodes, command)
  if (!episode) return { state: command.check ? "not-rerun" : "no-check" }
  // Only a run that began after the message was seen can answer it; one without a start cannot.
  const after = (run: CommandObservation | null): run is CommandObservation =>
    run !== null && run.startedAt !== null && run.startedAt > seenAt
  const { lastPass, lastFailure } = episode
  if (after(lastPass) && (!lastFailure || lastPass.sequence > lastFailure.sequence))
    return { state: "passed", episode, run: lastPass }
  if (!after(lastFailure)) return { state: "not-rerun" }
  const before =
    correctedEpisode(
      readCheckLedger(db, projectDirectory, command.source.taskID, { asOf: seenAt }),
      command,
    )?.lastFailure ?? null
  const result = { episode, run: lastFailure, before }
  if (!changeAttempted(db, projectDirectory, command, seenAt, lastFailure.startedAt!))
    return { state: "unattempted", ...result }
  // The tests it names say more than the exit code; where either run names none, compare outcomes.
  const was = new Set(before?.failingTests)
  const now = lastFailure.failingTests
  if (!was.size || !now.length) return { state: "recurred", ...result }
  if (now.some((name) => !was.has(name))) return { state: "changed", ...result }
  return { state: now.length < was.size ? "improved" : "recurred", ...result }
}
