import { createHash, randomUUID } from "node:crypto"
import { open } from "node:fs/promises"
import type { Database } from "bun:sqlite"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { processShared } from "../core/process-shared.ts"
import { outerPauseIn } from "../projects/pause.ts"
import {
  registerLifecycleTransitions,
  type AutomataLocationState,
  type AutomataRunState,
  type AutomataState,
} from "../runner/lifecycle-machines.ts"
import type { TaskRepository } from "../storage.ts"
import { AutomataConfig, type AutomataModel } from "./contract.ts"
import type { StopPoint } from "./host.ts"
import { AUTOMATA_AGENT } from "./agent-id.ts"
import { AutomataSchedule, coalesceMissed, nextOccurrence } from "./schedule.ts"

type Storage = Pick<TaskRepository, "read" | "atomic" | "projectDirectory">

export type AutomataRow = {
  id: string
  project_directory: string
  project_id: string
  name: string
  kind: "artifact" | "architect"
  state: AutomataState
  revision: number
  schedule_json: string
  timezone: string
  next_due_at: number | null
  created_at: number
  updated_at: number
}

export type RunTrigger = "scheduled" | "manual" | "retry"
export type AutomataRunRow = {
  seq: number
  id: string
  automata_id: string
  project_directory: string
  revision: number
  occurrence: string
  trigger: RunTrigger
  state: AutomataRunState
  due_at: number
  /** Occurrences this run stands in for, besides its own: it ran late, or it was skipped with them. */
  missed: number
  input: string | null
  retry_of: string | null
  blocked_by: string | null
  session_id: string
  message_id: string
  agent: string
  directory: string | null
  requested_model_json: string | null
  model_json: string | null
  attention: string | null
  error: string | null
  result: string | null
  tokens_in: number | null
  tokens_out: number | null
  tokens_cache_read: number | null
  created_at: number
  prompted_at: number | null
  started_at: number | null
  /** When a person stopped it; input its session takes later is not the run's. */
  stopped_at: number | null
  /** The ids of others' input the session had then; null when the host could not say. */
  stopped_inputs: string | null
  /** Non-foreign native sessions and their current input ids at Stop; null if unavailable. */
  stopped_sessions: string | null
  ended_at: number | null
}

export type AutomataLocationRow = {
  run_id: string
  directory: string
  state: AutomataLocationState
  reason: string | null
}

export type ArtifactRow = {
  id: string
  automata_id: string
  name: string
  media_type: string
  task_id: string | null
  revision: number
  bytes: number
  run_id: string
  updated_at: number
}

const AUTOMATA_COLUMNS =
  "id,project_directory,project_id,name,kind,state,revision,schedule_json,timezone,next_due_at,created_at,updated_at"
const RUN_COLUMNS =
  "seq,id,automata_id,project_directory,revision,occurrence,trigger,state,due_at,missed,input,retry_of,blocked_by,session_id,message_id,agent,directory,requested_model_json,model_json,attention,error,result,tokens_in,tokens_out,tokens_cache_read,created_at,prompted_at,started_at,stopped_at,stopped_inputs,stopped_sessions,ended_at"
const ARTIFACT_COLUMNS = "id,automata_id,name,media_type,task_id,revision,bytes,run_id,updated_at"

/** Open states a new occurrence must not overlap. An interrupted run does not hold its Automata. */
const LIVE = "('queued','launching','running','waiting','stopping')"
const OPEN = "('queued','launching','running','waiting','interrupted','stopping')"

/** Rows a scan reads per statement; scans repeat until a page is short. */
const PAGE = 100

export class AutomataConflictError extends Error {
  constructor(readonly revision: number) {
    super("This Automata was changed elsewhere")
  }
}
export class AutomataArchivedError extends Error {
  constructor() {
    super("This Automata is archived. Restore it, then run it.")
  }
}
export class AutomataMissingError extends Error {
  constructor(id: string) {
    super(`No Automata ${id} in this project`)
  }
}

const automataIn = (db: Database, project: string, id: string) =>
  db
    .query<AutomataRow, [string, string]>(
      `SELECT ${AUTOMATA_COLUMNS} FROM automata WHERE id=? AND project_directory=?`,
    )
    .get(id, project)

const runIn = (db: Database, id: string) =>
  db.query<AutomataRunRow, [string]>(`SELECT ${RUN_COLUMNS} FROM automata_runs WHERE id=?`).get(id)

const configIn = (db: Database, id: string, revision: number): AutomataConfig => {
  const row = db
    .query<{ config_json: string }, [string, number]>(
      "SELECT config_json FROM automata_revisions WHERE automata_id=? AND revision=?",
    )
    .get(id, revision)
  if (!row) throw new Error(`Automata ${id} has no revision ${revision}`)
  return JSON.parse(row.config_json) as AutomataConfig
}

/**
 * Automata of one project. Writes are single transactions: an occurrence is claimed and its next
 * due time advanced together, and every state moves through `lz_runner_transition`.
 */
export class AutomataStore {
  constructor(private readonly repository: Storage) {}

  get projectDirectory() {
    return this.repository.projectDirectory
  }

  private get project() {
    return this.projectDirectory
  }

  private write<T>(run: (db: Database) => T): T {
    return this.repository.atomic((db) => {
      registerLifecycleTransitions(db)
      return run(db)
    })
  }

  get(id: string): AutomataRow | undefined {
    return this.repository.read((db) => automataIn(db, this.project, id)) ?? undefined
  }

  config(id: string, revision: number): AutomataConfig {
    return this.repository.read((db) => configIn(db, id, revision))
  }

  run(id: string): AutomataRunRow | undefined {
    return this.repository.read((db) => runIn(db, id)) ?? undefined
  }

  /** `expectedRevision` 0 creates. Throws `AutomataConflictError` when another edit landed first. */
  save(input: {
    id: string
    projectID: string
    expectedRevision: number
    config: AutomataConfig
    now: number
  }): { id: string; revision: number } {
    const { id, config, now } = input
    const body = JSON.stringify(config)
    const schedule = JSON.stringify(config.schedule)
    return this.write((db) => {
      const current = automataIn(db, this.project, id)
      if (!current) {
        if (input.expectedRevision !== 0) throw new AutomataMissingError(id)
        db.query(
          `INSERT INTO automata(id,project_directory,project_id,name,kind,state,revision,schedule_json,timezone,next_due_at,created_at,updated_at)
           VALUES(?,?,?,?,?,'active',1,?,?,?,?,?)`,
        ).run(
          id,
          this.project,
          input.projectID,
          config.name,
          config.kind,
          schedule,
          config.timezone,
          nextOccurrence(config.schedule, config.timezone, now),
          now,
          now,
        )
        db.query("INSERT INTO automata_revisions VALUES(?,1,?,?)").run(id, body, now)
        return { id, revision: 1 }
      }
      const same = JSON.stringify(configIn(db, id, current.revision)) === body
      if (same) return { id, revision: current.revision }
      if (current.revision !== input.expectedRevision)
        throw new AutomataConflictError(current.revision)
      const revision = current.revision + 1
      const moved = current.schedule_json !== schedule || current.timezone !== config.timezone
      db.query("INSERT INTO automata_revisions VALUES(?,?,?,?)").run(id, revision, body, now)
      db.query(
        `UPDATE automata SET name=?,kind=?,revision=?,schedule_json=?,timezone=?,next_due_at=?,updated_at=?
         WHERE id=?`,
      ).run(
        config.name,
        config.kind,
        revision,
        schedule,
        config.timezone,
        // An edit that leaves the schedule alone keeps an occurrence that is already due.
        current.state === "active" && moved
          ? nextOccurrence(config.schedule, config.timezone, now)
          : current.next_due_at,
        now,
        id,
      )
      return { id, revision }
    })
  }

  /** A paused or archived Automata has no next occurrence; resuming counts from now, with no catch-up. */
  setState(id: string, state: AutomataState, now: number): AutomataRow {
    return this.write((db) => {
      const current = automataIn(db, this.project, id)
      if (!current) throw new AutomataMissingError(id)
      if (current.state === state) return current
      const next =
        state === "active"
          ? nextOccurrence(
              AutomataSchedule.parse(JSON.parse(current.schedule_json)),
              current.timezone,
              now,
            )
          : null
      return db
        .query<AutomataRow, [string, number | null, number, string]>(
          `UPDATE automata SET state=lz_runner_transition('automata',state,?),next_due_at=?,updated_at=?
           WHERE id=? RETURNING ${AUTOMATA_COLUMNS}`,
        )
        .get(state, next, now, id)!
    })
  }

  historyPresets(before: number, limit: number) {
    return this.repository.read((db) =>
      db
        .query<
          { id: string; name: string; kind: AutomataRow["kind"]; seq: number },
          [string, number, number]
        >(
          `SELECT id,name,kind,seq FROM automata
          WHERE project_directory=? AND seq<? ORDER BY seq DESC LIMIT ?`,
        )
        .all(this.project, before, limit),
    )
  }

  /** A preset needs a native trigger while it has no confirmed native owner. */
  nativeMigrationCandidates(): AutomataRow[] {
    return this.repository.read((db) =>
      db
        .query<AutomataRow, [string]>(
          `SELECT ${AUTOMATA_COLUMNS} FROM automata
         WHERE project_directory=? AND state<>'archived' AND id NOT IN (
           SELECT automata_id FROM automata_native_schedules WHERE native_id IS NOT NULL
         ) ORDER BY seq LIMIT ${PAGE}`,
        )
        .all(this.project),
    )
  }

  nativeSchedule(id: string) {
    return this.repository.read((db) =>
      db
        .query<{ session_id: string; native_id: string | null }, [string]>(
          "SELECT session_id,native_id FROM automata_native_schedules WHERE automata_id=?",
        )
        .get(id),
    )
  }

  reserveNativeSchedule(id: string): string {
    return this.write((db) => {
      const existing = db
        .query<{ session_id: string }, [string]>(
          `SELECT n.session_id FROM automata_native_schedules n JOIN automata a ON a.id=n.automata_id
         WHERE a.project_directory=? ORDER BY a.seq LIMIT 1`,
        )
        .get(this.project)?.session_id
      db.query(
        "INSERT OR IGNORE INTO automata_native_schedules(automata_id,session_id) VALUES(?,?)",
      ).run(id, existing ?? Session.ID.create())
      return db
        .query<{ session_id: string }, [string]>(
          "SELECT session_id FROM automata_native_schedules WHERE automata_id=?",
        )
        .get(id)!.session_id
    })
  }

  adoptNativeSchedule(
    id: string,
    revision: number,
    state: Exclude<AutomataState, "archived">,
    nativeID: string,
  ): boolean {
    return this.write((db) => {
      const row = automataIn(db, this.project, id)
      if (!row || row.revision !== revision || row.state !== state) return false
      return (
        db
          .query(
            "UPDATE automata_native_schedules SET native_id=? WHERE automata_id=? AND native_id IS NULL",
          )
          .run(nativeID, id).changes === 1
      )
    })
  }

  claimNativeDue(id: string, sessionID: string, now: number): AutomataRunRow | undefined {
    return this.write((db) => {
      const binding = db
        .query<{ session_id: string }, [string]>(
          "SELECT session_id FROM automata_native_schedules WHERE automata_id=? AND native_id IS NOT NULL",
        )
        .get(id)
      if (binding?.session_id !== sessionID || outerPauseIn(db, this.project)) return undefined
      const row = automataIn(db, this.project, id)
      if (!row || row.state === "archived") return undefined
      // OpenCode owns pause/resume. A migrated paused preset has no accumulated due time.
      if (row.next_due_at === null) {
        const schedule = AutomataSchedule.parse(JSON.parse(row.schedule_json))
        row.next_due_at = nextOccurrence(schedule, row.timezone, now - 60_000)
        db.query("UPDATE automata SET next_due_at=? WHERE id=?").run(row.next_due_at, id)
      }
      return this.claimScheduled(db, row, now)
    })
  }

  private claimScheduled(db: Database, row: AutomataRow, now: number) {
    if (row.next_due_at === null || row.next_due_at > now) return undefined
    const schedule = AutomataSchedule.parse(JSON.parse(row.schedule_json))
    const { latest, missed, next } = coalesceMissed(schedule, row.timezone, row.next_due_at, now)
    db.query("UPDATE automata SET next_due_at=?,updated_at=? WHERE id=?").run(next, now, row.id)
    return this.claim(db, row, {
      occurrence: `due:${latest}`,
      trigger: "scheduled",
      dueAt: latest,
      missed,
      now,
    })
  }

  /** The earliest due time of this project's active Automata. */
  nextDueAt(): number | undefined {
    return (
      this.repository.read((db) =>
        db
          .query<{ due: number | null }, [string]>(
            `SELECT min(next_due_at) AS due FROM automata WHERE next_due_at IS NOT NULL AND project_directory=?
                AND id NOT IN(SELECT automata_id FROM automata_native_schedules WHERE native_id IS NOT NULL)`,
          )
          .get(this.project),
      )?.due ?? undefined
    )
  }

  /**
   * Claim every due occurrence as a run row. Claim and the next due time commit together under the
   * write lock, so a second participant finds nothing due. Occurrences missed while nothing ran
   * become one run for the newest of them. A project or global dispatch pause leaves them due.
   */
  claimDue(now: number): AutomataRunRow[] {
    const due = this.repository.read((db) => {
      const rows: { id: string; due: number; seq: number }[] = []
      for (;;) {
        const last = rows.at(-1)
        const page = db
          .query<{ id: string; due: number; seq: number }, [string, number, number, number]>(
            `SELECT id,next_due_at AS due,seq FROM automata
             WHERE project_directory=? AND state='active' AND next_due_at<=? AND (next_due_at,seq)>(?,?)
               AND id NOT IN(SELECT automata_id FROM automata_native_schedules WHERE native_id IS NOT NULL)
             ORDER BY next_due_at,seq LIMIT ${PAGE}`,
          )
          .all(this.project, now, last?.due ?? -1, last?.seq ?? 0)
        rows.push(...page)
        if (page.length < PAGE) return rows
      }
    })
    const claimed: AutomataRunRow[] = []
    for (const { id } of due) {
      const run = this.write((db) => {
        if (outerPauseIn(db, this.project)) return undefined
        const row = automataIn(db, this.project, id)
        if (!row || row.state !== "active") return undefined
        if (
          db
            .query(
              "SELECT 1 FROM automata_native_schedules WHERE automata_id=? AND native_id IS NOT NULL",
            )
            .get(id)
        )
          return undefined
        return this.claimScheduled(db, row, now)
      })
      if (run) claimed.push(run)
    }
    return claimed
  }

  /** A person's run. The same request id is the same run; a live run refuses a second one. */
  claimManual(input: {
    id: string
    requestID: string
    input?: string
    retryOf?: string
    now: number
  }): { run: AutomataRunRow } | { busy: AutomataRunRow } {
    return this.write((db) => {
      const row = automataIn(db, this.project, input.id)
      if (!row) throw new AutomataMissingError(input.id)
      const occurrence = `request:${input.requestID}`
      const same = db
        .query<AutomataRunRow, [string, string]>(
          `SELECT ${RUN_COLUMNS} FROM automata_runs WHERE automata_id=? AND occurrence=?`,
        )
        .get(row.id, occurrence)
      if (same) return { run: same }
      if (row.state === "archived") throw new AutomataArchivedError()
      const live = this.liveRun(db, row.id)
      if (live) return { busy: live }
      const retried = input.retryOf ? runIn(db, input.retryOf) : undefined
      if (input.retryOf && retried?.automata_id !== row.id)
        throw new AutomataMissingError(input.retryOf)
      return {
        run: this.claim(db, row, {
          occurrence,
          trigger: input.retryOf ? "retry" : "manual",
          dueAt: input.now,
          missed: 0,
          now: input.now,
          ...((input.input ?? retried?.input) ? { input: input.input ?? retried!.input! } : {}),
          ...(input.retryOf ? { retryOf: input.retryOf } : {}),
        })!,
      }
    })
  }

  private liveRun(db: Database, automataID: string) {
    return db
      .query<AutomataRunRow, [string, string]>(
        `SELECT ${RUN_COLUMNS} FROM automata_runs
         WHERE project_directory=? AND automata_id=? AND state IN ${LIVE} LIMIT 1`,
      )
      .get(this.project, automataID)
  }

  private claim(
    db: Database,
    row: AutomataRow,
    input: {
      occurrence: string
      trigger: RunTrigger
      dueAt: number
      missed: number
      now: number
      input?: string
      retryOf?: string
    },
  ): AutomataRunRow | undefined {
    const live = input.trigger === "scheduled" ? this.liveRun(db, row.id) : null
    if (live) {
      // A run that outlasts several occurrences is one skipped row, counting them.
      const last = db
        .query<AutomataRunRow, [string]>(
          `SELECT ${RUN_COLUMNS} FROM automata_runs WHERE automata_id=? ORDER BY seq DESC LIMIT 1`,
        )
        .get(row.id)
      if (last?.state === "skipped" && last.blocked_by === live.id)
        return db
          .query<AutomataRunRow, [string, number, number, number, string]>(
            `UPDATE automata_runs SET occurrence=?,due_at=?,missed=missed+?+1,ended_at=?
             WHERE id=? RETURNING ${RUN_COLUMNS}`,
          )
          .get(input.occurrence, input.dueAt, input.missed, input.now, last.id)!
    }
    const config = configIn(db, row.id, row.revision)
    const inserted = db
      .query<AutomataRunRow, (string | number | null)[]>(
        `INSERT INTO automata_runs(id,automata_id,project_directory,revision,occurrence,trigger,state,
           due_at,missed,input,retry_of,session_id,message_id,agent,requested_model_json,created_at)
         VALUES(?,?,?,?,?,?,'queued',?,?,?,?,?,?,?,?,?)
         ON CONFLICT(automata_id,occurrence) DO NOTHING RETURNING ${RUN_COLUMNS}`,
      )
      .get(
        randomUUID(),
        row.id,
        this.project,
        row.revision,
        input.occurrence,
        input.trigger,
        input.dueAt,
        input.missed,
        input.input ?? null,
        input.retryOf ?? null,
        Session.ID.create(),
        SessionMessage.ID.create(),
        config.kind === "architect" ? "architect" : AUTOMATA_AGENT,
        config.model ? JSON.stringify(config.model) : null,
        input.now,
      )
    if (!inserted) return undefined
    if (live) {
      db.query("UPDATE automata_runs SET blocked_by=? WHERE id=?").run(live.id, inserted.id)
      return this.moveIn(db, inserted.id, "queued", "skipped", {
        ended_at: input.now,
        error: "The previous run was still working.",
      })
    }
    db.query(
      "INSERT INTO automata_links(run_id,kind,target_id,created_at) VALUES(?,'session',?,?)",
    ).run(inserted.id, inserted.session_id, input.now)
    return inserted
  }

  private moveIn(
    db: Database,
    id: string,
    from: AutomataRunState,
    to: AutomataRunState,
    set: Partial<AutomataRunRow>,
  ): AutomataRunRow | undefined {
    const entries = Object.entries(set)
    return (
      db
        .query<AutomataRunRow, (string | number | null)[]>(
          `UPDATE automata_runs SET state=lz_runner_transition('automataRun',state,?)
             ${entries.map(([key]) => `,${key}=?`).join("")}
           WHERE id=? AND state=? RETURNING ${RUN_COLUMNS}`,
        )
        .get(to, ...entries.map(([, value]) => value as string | number | null), id, from) ??
      undefined
    )
  }

  /** Undefined when the run is no longer in `from`: another participant moved it first. */
  move(
    id: string,
    from: AutomataRunState,
    to: AutomataRunState,
    set: Partial<
      Omit<AutomataRunRow, "seq" | "id" | "automata_id" | "state" | "session_id" | "message_id">
    > = {},
  ): AutomataRunRow | undefined {
    return this.write((db) => this.moveIn(db, id, from, to, set))
  }

  /** A fact about an open run that is not a state change; written only when it differs. */
  note(
    id: string,
    set: Partial<
      Pick<AutomataRunRow, "attention" | "error" | "started_at" | "prompted_at" | "directory">
    >,
  ) {
    const entries = Object.entries(set)
    this.repository.atomic((db) =>
      db
        .query(
          `UPDATE automata_runs SET ${entries.map(([key]) => `${key}=?`).join(",")}
           WHERE id=? AND state IN ${OPEN} AND (${entries.map(([key]) => `${key} IS NOT ?`).join(" OR ")})`,
        )
        .run(
          ...entries.map(([, value]) => value as string | number | null),
          id,
          ...entries.map(([, value]) => value as string | number | null),
        ),
    )
  }

  /** Earlier runs of this Automata whose turn was interrupted and may have been continued since. */
  interruptedBefore(run: Pick<AutomataRunRow, "automata_id" | "seq">): AutomataRunRow[] {
    return this.paged((db, after) =>
      db
        .query<AutomataRunRow, [string, string, number, number]>(
          `SELECT ${RUN_COLUMNS} FROM automata_runs
           WHERE project_directory=? AND automata_id=? AND state='interrupted' AND seq<? AND seq>?
           ORDER BY seq LIMIT ${PAGE}`,
        )
        .all(this.project, run.automata_id, run.seq, after),
    )
  }

  /** An earlier run of this Automata that is live: one continued after this run was claimed. */
  liveBefore(run: Pick<AutomataRunRow, "automata_id" | "seq">): AutomataRunRow | undefined {
    return (
      this.repository.read((db) =>
        db
          .query<AutomataRunRow, [string, string, number]>(
            `SELECT ${RUN_COLUMNS} FROM automata_runs
             WHERE project_directory=? AND automata_id=? AND state IN ${LIVE} AND seq<? LIMIT 1`,
          )
          .get(this.project, run.automata_id, run.seq),
      ) ?? undefined
    )
  }

  openRuns(): AutomataRunRow[] {
    return this.paged((db, after) =>
      db
        .query<AutomataRunRow, [string, number]>(
          `SELECT ${RUN_COLUMNS} FROM automata_runs
           WHERE project_directory=? AND state IN ${OPEN} AND seq>? ORDER BY seq LIMIT ${PAGE}`,
        )
        .all(this.project, after),
    )
  }

  private paged<T extends { seq: number }>(page: (db: Database, after: number) => T[]): T[] {
    return this.repository.read((db) => {
      const rows: T[] = []
      for (;;) {
        const next = page(db, rows.at(-1)?.seq ?? 0)
        rows.push(...next)
        if (next.length < PAGE) return rows
      }
    })
  }

  /** Runs before `beforeSeq`, newest first: a page of history for an agent. */
  runsBefore(automataID: string, beforeSeq: number, limit: number): AutomataRunRow[] {
    return this.repository.read((db) =>
      db
        .query<AutomataRunRow, [string, number, number]>(
          `SELECT ${RUN_COLUMNS} FROM automata_runs
           WHERE automata_id=? AND seq<? ORDER BY seq DESC LIMIT ?`,
        )
        .all(automataID, beforeSeq, limit),
    )
  }

  /** The newest settled run before this one, and the newest that succeeded when it is another. */
  priorRuns(run: Pick<AutomataRunRow, "automata_id" | "seq">) {
    const newest = (states: string) =>
      this.repository.read((db) =>
        db
          .query<AutomataRunRow, [string, number]>(
            `SELECT ${RUN_COLUMNS} FROM automata_runs
             WHERE automata_id=? AND seq<? AND state IN ${states} ORDER BY seq DESC LIMIT 1`,
          )
          .get(run.automata_id, run.seq),
      ) ?? undefined
    const latest = newest("('succeeded','failed','cancelled')")
    const succeeded = latest?.state === "succeeded" ? latest : newest("('succeeded')")
    return { latest, succeeded }
  }

  /** The run a session belongs to, in any project: an on-demand folder is its own OpenCode project. */
  runOfSession(sessionID: string): AutomataRunRow | undefined {
    return (
      this.repository.read((db) =>
        db
          .query<AutomataRunRow, [string]>(
            `SELECT ${RUN_COLUMNS.split(",")
              .map((column) => `r.${column}`)
              .join(",")} FROM automata_links l JOIN automata_runs r ON r.id=l.run_id
             WHERE l.kind='session' AND l.target_id=? ORDER BY r.seq DESC LIMIT 1`,
          )
          .get(sessionID),
      ) ?? undefined
    )
  }

  /** Whether any of these sessions is a run's of this project's Automata. */
  /** The stopped run a session is, of any project. */
  stoppedRun(sessionID: string): AutomataRunRow | undefined {
    return (
      this.repository.read((db) =>
        db
          .query<AutomataRunRow, [string]>(
            `SELECT ${RUN_COLUMNS} FROM automata_runs
             WHERE session_id=? AND state IN ('stopping','cancelled') AND stopped_at IS NOT NULL`,
          )
          .get(sessionID),
      ) ?? undefined
    )
  }

  ownsSession(sessionIDs: readonly string[]): boolean {
    return this.repository.read(
      (db) =>
        db
          .query(
            `SELECT 1 FROM json_each(?) j JOIN automata_links l ON l.kind='session' AND l.target_id=j.value
             JOIN automata_runs r ON r.id=l.run_id WHERE r.project_directory=? LIMIT 1`,
          )
          .get(JSON.stringify(sessionIDs), this.project) !== null,
    )
  }

  links(runID: string): { kind: string; target_id: string }[] {
    return this.paged((db, after) =>
      db
        .query<{ seq: number; kind: string; target_id: string }, [string, number]>(
          `SELECT seq,kind,target_id FROM automata_links WHERE run_id=? AND seq>? ORDER BY seq LIMIT ${PAGE}`,
        )
        .all(runID, after),
    ).map(({ kind, target_id }) => ({ kind, target_id }))
  }

  // Locations

  reserveLocation(runID: string, directory: string, now: number) {
    this.repository.atomic((db) =>
      db
        .query(
          `INSERT INTO automata_locations(run_id,project_directory,directory,state,created_at)
           VALUES(?,?,?,'creating',?) ON CONFLICT(run_id) DO NOTHING`,
        )
        .run(runID, this.project, directory, now),
    )
  }

  location(runID: string): AutomataLocationRow | undefined {
    return (
      this.repository.read((db) =>
        db
          .query<AutomataLocationRow, [string]>(
            "SELECT run_id,directory,state,reason FROM automata_locations WHERE run_id=?",
          )
          .get(runID),
      ) ?? undefined
    )
  }

  moveLocation(
    runID: string,
    from: AutomataLocationState,
    to: AutomataLocationState,
    now?: number,
  ): boolean {
    return this.write((db) => {
      const moved =
        db
          .query(
            `UPDATE automata_locations SET state=lz_runner_transition('automataLocation',state,?),
               reason=NULL,removed_at=? WHERE run_id=? AND state=?`,
          )
          .run(to, to === "removed" ? (now ?? null) : null, runID, from).changes === 1
      if (moved && to === "removed")
        db.query("DELETE FROM automata_location_files WHERE run_id=?").run(runID)
      return moved
    })
  }

  /** Keep a folder for the files in it that no artifact holds; they are listed a page at a time. */
  retainLocation(runID: string, files: readonly string[]) {
    this.moveLocation(runID, "creating", "active")
    this.write((db) => {
      db.query(
        `UPDATE automata_locations SET state=lz_runner_transition('automataLocation',state,'retained'),reason=?
         WHERE run_id=? AND state='active'`,
      ).run(
        files.length === 1
          ? `${files[0]} is not saved as an artifact.`
          : `${files.length} files are not saved as artifacts.`,
        runID,
      )
      db.query("DELETE FROM automata_location_files WHERE run_id=?").run(runID)
      const insert = db.query("INSERT INTO automata_location_files(run_id,path) VALUES(?,?)")
      for (const file of files) insert.run(runID, file)
    })
  }

  /** Why a folder is still there, when it is not what its state says; written when it differs. */
  noteLocation(runID: string, reason: string) {
    this.repository.atomic((db) =>
      db
        .query(
          "UPDATE automata_locations SET reason=? WHERE run_id=? AND state<>'removed' AND reason IS NOT ?",
        )
        .run(reason, runID, reason),
    )
  }

  /** Folders of ended runs that cleanup still has to decide or finish. */
  locationsToClean(): (AutomataLocationRow & { session_id: string })[] {
    return this.paged((db, after) =>
      db
        .query<AutomataLocationRow & { session_id: string; seq: number }, [string, number]>(
          `SELECT l.seq,l.run_id,l.directory,l.state,l.reason,r.session_id
           FROM automata_locations l JOIN automata_runs r ON r.id=l.run_id
           WHERE l.project_directory=? AND l.state IN ('creating','active','discarding')
             AND l.state<>'removed' AND r.state NOT IN ${OPEN} AND l.seq>? ORDER BY l.seq LIMIT ${PAGE}`,
        )
        .all(this.project, after),
    )
  }

  /**
   * Plans and tasks of this run that are not finished: their work may refer to its folder. A task of
   * a plan is the plan's; one without is open until it is integrated, cancelled, failed or retired.
   */
  openObligations(runID: string): number {
    return this.repository.read(
      (db) =>
        db
          .query<{ n: number }, [string, string]>(
            `SELECT
               (SELECT COUNT(*) FROM automata_links k JOIN runner_plans p ON p.id=k.target_id
                 WHERE k.run_id=? AND k.kind='plan' AND p.state NOT IN ('integrated','cancelled'))
             + (SELECT COUNT(*) FROM automata_links k JOIN tasks t ON t.id=k.target_id
                 LEFT JOIN task_schedule s ON s.task_id=t.id
                 WHERE k.run_id=? AND k.kind='task'
                   AND NOT EXISTS(SELECT 1 FROM runner_nodes n WHERE n.task_id=t.id)
                   AND (s.task_id IS NULL
                     OR (s.retired=0 AND s.bucket NOT IN ('integrated','cancelled','failed')))) AS n`,
          )
          .get(runID, runID)!.n,
    )
  }

  // Artifacts

  artifacts(automataID: string): ArtifactRow[] {
    return this.paged((db, after) =>
      db
        .query<ArtifactRow & { seq: number }, [string, number]>(
          `SELECT seq,${ARTIFACT_COLUMNS} FROM automata_artifacts
           WHERE automata_id=? AND seq>? ORDER BY seq LIMIT ${PAGE}`,
        )
        .all(automataID, after),
    ).map(({ seq: _seq, ...artifact }) => artifact)
  }

  artifact(automataID: string, name: string): ArtifactRow | undefined {
    return (
      this.repository.read((db) =>
        db
          .query<ArtifactRow, [string, string]>(
            `SELECT ${ARTIFACT_COLUMNS} FROM automata_artifacts WHERE automata_id=? AND name=?`,
          )
          .get(automataID, name),
      ) ?? undefined
    )
  }

  /** Resolve a panel artifact only within this store's project. */
  artifactByID(id: string): ArtifactRow | undefined {
    return (
      this.repository.read((db) =>
        db
          .query<ArtifactRow, [string, string]>(
            `SELECT ${ARTIFACT_COLUMNS} FROM automata_artifacts WHERE id=? AND project_directory=?`,
          )
          .get(id, this.repository.projectDirectory),
      ) ?? undefined
    )
  }

  hasRevision(artifactID: string, revision: number): boolean {
    return this.repository.read(
      (db) =>
        db
          .query("SELECT 1 FROM automata_artifact_revisions WHERE artifact_id=? AND revision=?")
          .get(artifactID, revision) !== null,
    )
  }

  /** A revision's bytes, a stored piece at a time. */
  *artifactContent(artifactID: string, revision: number): Generator<Uint8Array> {
    for (let ord = 0; ; ord++) {
      const piece = this.repository.read((db) =>
        db
          .query<{ content: Uint8Array }, [string, number, number]>(
            `SELECT c.content FROM automata_artifact_revisions v
             JOIN automata_artifact_chunks c ON c.content_id=v.content_id
             WHERE v.artifact_id=? AND v.revision=? AND c.ord=?`,
          )
          .get(artifactID, revision, ord),
      )
      if (!piece) return
      yield piece.content
    }
  }

  /** Whether these bytes are a kept revision of one of the Automata's artifacts. */
  holdsContent(automataID: string, sha256: string): boolean {
    return this.repository.read(
      (db) =>
        db
          .query(
            `SELECT 1 FROM automata_artifact_revisions v JOIN automata_artifacts a ON a.id=v.artifact_id
             WHERE v.sha256=? AND a.automata_id=? LIMIT 1`,
          )
          .get(sha256, automataID) !== null,
    )
  }

  /**
   * Append a revision. `expectedRevision` is the revision the author read (0 creates): when another
   * landed since, nothing is kept. Unchanged content is not a new revision. A file is read and
   * stored a piece per write; the revision, written last, is what makes the pieces part of it.
   */
  async saveArtifact(input: {
    run: Pick<AutomataRunRow, "id" | "automata_id" | "project_directory">
    sessionID: string
    name: string
    mediaType: string
    /** The bytes, or the file that holds them. */
    content: Uint8Array | { path: string }
    expectedRevision: number
    taskID?: string | null
    sourcePath?: string
    note?: string
    now: number
  }): Promise<{ id: string; revision: number; changed: boolean } | { conflict: number }> {
    /** What the artifact is now settles the save without writing: unchanged, or another's edit. */
    const settled = (db: Database, sha256: string) => {
      const current = db
        .query<{ id: string; revision: number; sha256: string }, [string, string]>(
          `SELECT a.id,a.revision,v.sha256 FROM automata_artifacts a
           JOIN automata_artifact_revisions v ON v.artifact_id=a.id AND v.revision=a.revision
           WHERE a.automata_id=? AND a.name=?`,
        )
        .get(input.run.automata_id, input.name)
      if (current?.sha256 === sha256)
        return { done: { id: current.id, revision: current.revision, changed: false } }
      const revision = current?.revision ?? 0
      if (revision !== input.expectedRevision) return { done: { conflict: revision } }
      return { id: current?.id ?? randomUUID(), revision: revision + 1 }
    }
    const hash = createHash("sha256")
    for await (const piece of piecesOf(input.content)) hash.update(piece)
    const sha256 = hash.digest("hex")
    const early = this.repository.read((db) => settled(db, sha256))
    if (early.done) return early.done
    const contentID = randomUUID()
    uploads().add(contentID)
    try {
      this.repository.atomic((db) =>
        db
          .query("INSERT INTO automata_artifact_uploads(content_id,process_id) VALUES(?,?)")
          .run(contentID, process.pid),
      )
      // Hashed again as stored: a file can change between the two reads.
      const stored = createHash("sha256")
      let bytes = 0
      let ord = 0
      for await (const piece of piecesOf(input.content)) {
        this.repository.atomic((db) =>
          db
            .query("INSERT INTO automata_artifact_chunks(content_id,ord,content) VALUES(?,?,?)")
            .run(contentID, ord++, piece),
        )
        stored.update(piece)
        bytes += piece.byteLength
      }
      const saved = stored.digest("hex")
      const result = this.repository.atomic((db) => {
        const target = settled(db, saved)
        if (target.done) return target.done
        const { id, revision } = target
        db.query(
          `INSERT INTO automata_artifacts(id,automata_id,project_directory,name,media_type,task_id,revision,bytes,run_id,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(automata_id,name) DO UPDATE SET media_type=excluded.media_type,
             task_id=COALESCE(excluded.task_id,task_id),revision=excluded.revision,
             bytes=excluded.bytes,run_id=excluded.run_id,updated_at=excluded.updated_at`,
        ).run(
          id,
          input.run.automata_id,
          input.run.project_directory,
          input.name,
          input.mediaType,
          input.taskID ?? null,
          revision,
          bytes,
          input.run.id,
          input.now,
          input.now,
        )
        db.query(
          `INSERT INTO automata_artifact_revisions(artifact_id,revision,run_id,session_id,content_id,bytes,sha256,source_path,note,created_at)
           VALUES(?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          id,
          revision,
          input.run.id,
          input.sessionID,
          contentID,
          bytes,
          saved,
          input.sourcePath ?? null,
          input.note ?? null,
          input.now,
        )
        db.query("DELETE FROM automata_artifact_uploads WHERE content_id=?").run(contentID)
        return { id, revision, changed: true }
      })
      if ("conflict" in result || !result.changed) await this.dropUpload(contentID)
      return result
    } catch (error) {
      await this.dropUpload(contentID)
      throw error
    } finally {
      uploads().delete(contentID)
    }
  }

  /** Drop the pieces of saves whose process ended before the revision was written. */
  async dropAbandonedUploads() {
    const held = this.repository.read((db) =>
      db
        .query<{ content_id: string; process_id: number }, []>(
          `SELECT content_id,process_id FROM automata_artifact_uploads LIMIT ${PAGE}`,
        )
        .all(),
    )
    for (const { content_id, process_id } of held)
      if (process_id === process.pid ? !uploads().has(content_id) : !isAlive(process_id))
        await this.dropUpload(content_id)
  }

  private async dropUpload(contentID: string) {
    for (;;) {
      const dropped = this.repository.atomic(
        (db) =>
          db
            .query(
              `DELETE FROM automata_artifact_chunks WHERE seq IN
               (SELECT seq FROM automata_artifact_chunks WHERE content_id=? LIMIT ${PAGE})`,
            )
            .run(contentID).changes,
      )
      if (dropped < PAGE) break
      await Bun.sleep(0)
    }
    this.repository.atomic((db) =>
      db.query("DELETE FROM automata_artifact_uploads WHERE content_id=?").run(contentID),
    )
  }
}

/** The saves this process is writing, across plugin copies. */
const uploads = () => processShared("automata-uploads.v1", () => new Set<string>())

function isAlive(processID: number) {
  try {
    process.kill(processID, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Bytes per stored piece: what one read of an artifact holds in memory. */
export const ARTIFACT_PIECE = 128 * 1024

async function* piecesOf(content: Uint8Array | { path: string }): AsyncGenerator<Uint8Array> {
  if (content instanceof Uint8Array) {
    for (let at = 0; at < content.byteLength; at += ARTIFACT_PIECE)
      yield content.subarray(at, at + ARTIFACT_PIECE)
    return
  }
  const file = await open(content.path, "r")
  try {
    for (;;) {
      const piece = new Uint8Array(ARTIFACT_PIECE)
      let length = 0
      // A short read is not the end of the file: pieces are whole so far as it goes.
      for (;;) {
        const { bytesRead } = await file.read(piece, length, ARTIFACT_PIECE - length, null)
        length += bytesRead
        if (bytesRead === 0 || length === ARTIFACT_PIECE) break
      }
      if (length === 0) return
      yield piece.subarray(0, length)
    }
  } finally {
    await file.close()
  }
}

export const modelOf = (json: string | null): AutomataModel | undefined =>
  json ? (JSON.parse(json) as AutomataModel) : undefined

export const stopPoint = (
  run: Pick<AutomataRunRow, "message_id" | "stopped_at" | "stopped_inputs" | "stopped_sessions">,
): StopPoint => {
  const sessions = run.stopped_sessions
    ? (JSON.parse(run.stopped_sessions) as (string | { id: string; inputs?: string[] })[])
    : undefined
  return {
    messageID: run.message_id,
    since: run.stopped_at ?? 0,
    ...(run.stopped_inputs ? { before: JSON.parse(run.stopped_inputs) as string[] } : {}),
    ...(sessions
      ? {
          sessions: sessions.map((session) => (typeof session === "string" ? session : session.id)),
          sessionInputs: Object.fromEntries(
            sessions.flatMap((session) =>
              typeof session === "string" || !session.inputs ? [] : [[session.id, session.inputs]],
            ),
          ),
        }
      : {}),
  }
}
