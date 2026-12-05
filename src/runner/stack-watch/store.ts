import type { Database } from "bun:sqlite"
import { randomUUID } from "node:crypto"
import type { TaskRepository } from "../../storage.ts"
import { mergeIntentTransition, stackWatchTransition, type StackWatchState } from "./machine.ts"
import { reconcileStackWatchIn } from "./reconcile.ts"

export type StackWatchMode = "top" | "through"
export type StackMemberState = "OPEN" | "CLOSED" | "MERGED"

export type StackWatchInput = {
  projectDirectory: string
  taskID?: string
  targetID?: string
  pullRequestNumber?: number
  remote: string
  repository: string
  stackNumber: number
  mode?: StackWatchMode
  selectedThrough?: number | null
}

export type StackWatchRow = StackWatchInput & {
  id: string
  mode: StackWatchMode
  selectedThrough: number | null
  selectedMembers: Array<{ number: number; branch: string; head: string }> | null
  selectedMembersJSON?: string | null
  state: StackWatchState
  attempts: number
  nextAttemptAt: number
  lastError: string | null
  leaseOwner: string | null
  leaseExpiresAt: number | null
  lastObservedAt: number | null
  createdAt: number
  updatedAt: number
}

export type StackMemberRow = {
  watchID: string
  number: number
  state: StackMemberState
  mergedAt: string | null
  headRefName: string
  headRefOid: string
  baseRefName: string
  baseRefOid?: string | null
  observedAt: number
}

export type SelectedStackMember = { number: number; branch: string; head: string }
export type StackMergeClaim = {
  targetID: string
  state: "claimed" | "pending" | "submitted" | "hold"
  members: SelectedStackMember[]
  selection: "top" | "through"
  through: number | null
  result: string | null
  error: string | null
}

function mergeClaimIn(
  db: Database,
  projectDirectory: string,
  repository: string,
  stackNumber: number,
): StackMergeClaim | undefined {
  const row = db
    .query<
      {
        target_id: string
        state: StackMergeClaim["state"]
        selection: StackMergeClaim["selection"]
        selected_through: number | null
        members_json: string
        result_json: string | null
        error: string | null
      },
      [string, string, number]
    >(
      `SELECT target_id,state,selection,selected_through,members_json,result_json,error
       FROM runner_stack_merge_claims
       WHERE project_directory=? AND repository=? AND stack_number=?`,
    )
    .get(projectDirectory, repository, stackNumber)
  if (!row) return undefined
  return {
    targetID: row.target_id,
    state: row.state,
    members: JSON.parse(row.members_json) as SelectedStackMember[],
    selection: row.selection,
    through: row.selected_through,
    result: row.result_json,
    error: row.error,
  }
}

export function installStackWatchSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runner_stack_watches (
      id TEXT PRIMARY KEY,
      project_directory TEXT NOT NULL,
      task_id TEXT,
      target_id TEXT,
      remote TEXT NOT NULL,
      repository TEXT NOT NULL,
      stack_number INTEGER NOT NULL,
      mode TEXT NOT NULL DEFAULT 'top' CHECK(mode IN ('top','through')),
      selected_through INTEGER,
      selected_members_json TEXT,
      state TEXT NOT NULL DEFAULT 'queued',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL,
      last_error TEXT,
      lease_owner TEXT,
      lease_expires_at INTEGER,
      last_observed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(project_directory,repository,stack_number)
    );
    CREATE TABLE IF NOT EXISTS runner_stack_watch_members (
      watch_id TEXT NOT NULL REFERENCES runner_stack_watches(id) ON DELETE CASCADE,
      pull_request_number INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('OPEN','CLOSED','MERGED')),
      merged_at TEXT,
      head_ref_name TEXT NOT NULL,
      head_ref_oid TEXT NOT NULL,
      base_ref_name TEXT NOT NULL,
      base_ref_oid TEXT,
      observed_at INTEGER NOT NULL,
      PRIMARY KEY(watch_id,pull_request_number)
    );
    CREATE TABLE IF NOT EXISTS runner_stack_watch_targets (
      watch_id TEXT NOT NULL REFERENCES runner_stack_watches(id) ON DELETE CASCADE,
      target_id TEXT NOT NULL,
      task_id TEXT,
      pull_request_number INTEGER NOT NULL,
      ordinal INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(watch_id,target_id),
      UNIQUE(watch_id,pull_request_number)
    );
    CREATE INDEX IF NOT EXISTS runner_stack_watches_due
      ON runner_stack_watches(project_directory,state,next_attempt_at);
    CREATE INDEX IF NOT EXISTS runner_stack_watch_members_number
      ON runner_stack_watch_members(watch_id,pull_request_number);
    CREATE INDEX IF NOT EXISTS runner_stack_watch_targets_target
      ON runner_stack_watch_targets(target_id);
    CREATE TABLE IF NOT EXISTS runner_stack_merge_claims (
      project_directory TEXT NOT NULL,
      repository TEXT NOT NULL,
      stack_number INTEGER NOT NULL,
      target_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('claimed','pending','submitted','hold')),
      selection TEXT NOT NULL CHECK(selection IN ('top','through')),
      selected_through INTEGER,
      members_json TEXT NOT NULL,
      result_json TEXT,
      error TEXT,
      owner TEXT,
      lease_expires_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(project_directory,repository,stack_number)
    );
  `)
  const watchColumns = new Set(
    db
      .query<{ name: string }, []>("PRAGMA table_info('runner_stack_watches')")
      .all()
      .map((column) => column.name),
  )
  if (!watchColumns.has("selected_members_json"))
    db.exec("ALTER TABLE runner_stack_watches ADD COLUMN selected_members_json TEXT")
  const memberColumns = new Set(
    db
      .query<{ name: string }, []>("PRAGMA table_info('runner_stack_watch_members')")
      .all()
      .map((column) => column.name),
  )
  if (!memberColumns.has("base_ref_oid"))
    db.exec("ALTER TABLE runner_stack_watch_members ADD COLUMN base_ref_oid TEXT")
}

function selectColumns() {
  return `id,project_directory AS projectDirectory,task_id AS taskID,target_id AS targetID,
    remote,repository,stack_number AS stackNumber,mode,selected_through AS selectedThrough,
    selected_members_json AS selectedMembersJSON,
    state,attempts,next_attempt_at AS nextAttemptAt,last_error AS lastError,
    lease_owner AS leaseOwner,lease_expires_at AS leaseExpiresAt,last_observed_at AS lastObservedAt,
    created_at AS createdAt,updated_at AS updatedAt`
}

function rowIn(db: Database, id: string): StackWatchRow | undefined {
  const row =
    db
      .query<StackWatchRow, [string]>(
        `SELECT ${selectColumns()} FROM runner_stack_watches WHERE id=?`,
      )
      .get(id) ?? undefined
  if (!row) return
  return {
    ...row,
    selectedMembers: row.selectedMembersJSON ? JSON.parse(row.selectedMembersJSON) : null,
  }
}

function watchForTarget(db: Database, project: string, targetID: string) {
  const binding = db
    .query<{ id: string }, [string, string]>(
      `SELECT w.id FROM runner_stack_watch_targets t JOIN runner_stack_watches w ON w.id=t.watch_id
       WHERE t.target_id=? AND w.project_directory=? LIMIT 1`,
    )
    .get(targetID, project)
  return binding ? rowIn(db, binding.id) : undefined
}

function requireWatch(db: Database, project: string, targetID: string) {
  const watch = watchForTarget(db, project, targetID)
  if (!watch) throw new Error("Enroll the task's PR in its GitHub stack first")
  return watch
}

function requireIdleMerge(db: Database, watch: StackWatchRow) {
  if (
    db
      .query(
        "SELECT 1 FROM runner_stack_merge_claims WHERE project_directory=? AND repository=? AND stack_number=?",
      )
      .get(watch.projectDirectory, watch.repository, watch.stackNumber)
  )
    throw new Error(
      "A stack merge is already in progress or awaiting GitHub confirmation. Inspect the queue and PRs.",
    )
}

export class StackWatchStore {
  constructor(readonly repository: TaskRepository) {}

  enroll(input: StackWatchInput, now = Date.now()): StackWatchRow {
    if (!Number.isInteger(input.stackNumber) || input.stackNumber <= 0)
      throw new Error("Stack number must be positive")
    return this.repository.atomic((db) => {
      const existing = db
        .query<{ id: string }, [string, string, number]>(
          "SELECT id FROM runner_stack_watches WHERE project_directory=? AND repository=? AND stack_number=?",
        )
        .get(input.projectDirectory, input.repository, input.stackNumber)
      if (existing) {
        const previous = rowIn(db, existing.id)!
        const activePoll = previous.state === "polling" && previous.leaseOwner !== null
        db.query(
          `UPDATE runner_stack_watches SET task_id=COALESCE(?,task_id),target_id=COALESCE(?,target_id),remote=?,mode=?,selected_through=?,selected_members_json=?,next_attempt_at=?,state=?,last_error=NULL,lease_owner=?,lease_expires_at=?,updated_at=? WHERE id=?`,
        ).run(
          input.taskID ?? null,
          input.targetID ?? null,
          input.remote,
          input.mode ?? previous.mode,
          input.selectedThrough ?? previous.selectedThrough,
          previous.selectedMembersJSON ?? null,
          activePoll ? previous.nextAttemptAt : now,
          activePoll ? previous.state : "queued",
          activePoll ? previous.leaseOwner : null,
          activePoll ? previous.leaseExpiresAt : null,
          now,
          existing.id,
        )
        this.bindTarget(db, existing.id, input, now)
        return rowIn(db, existing.id)!
      }
      const id = randomUUID()
      db.query(
        `INSERT INTO runner_stack_watches(id,project_directory,task_id,target_id,remote,repository,stack_number,mode,selected_through,selected_members_json,state,next_attempt_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?, 'queued',?,?,?)`,
      ).run(
        id,
        input.projectDirectory,
        input.taskID ?? null,
        input.targetID ?? null,
        input.remote,
        input.repository,
        input.stackNumber,
        input.mode ?? "top",
        input.selectedThrough ?? null,
        null,
        now,
        now,
        now,
      )
      this.bindTarget(db, id, input, now)
      return rowIn(db, id)!
    })
  }

  private bindTarget(db: Database, watchID: string, input: StackWatchInput, now: number): void {
    if (!input.targetID) return
    const old = watchForTarget(db, input.projectDirectory, input.targetID)
    if (old && old.id !== watchID) {
      requireIdleMerge(db, old)
      if (old.selectedMembers?.length)
        throw new Error("Hold the previous stack selection, then inspect the moved PR again.")
      db.query("DELETE FROM runner_stack_watch_targets WHERE watch_id=? AND target_id=?").run(
        old.id,
        input.targetID,
      )
      db.query(
        "UPDATE runner_stack_watches SET target_id=NULL,task_id=NULL WHERE id=? AND target_id=?",
      ).run(old.id, input.targetID)
    }
    const number =
      input.pullRequestNumber ??
      this.pullRequestNumberIn(db, input.projectDirectory, input.targetID)
    if (number === undefined) return
    const ordinal =
      db
        .query<{ next: number | null }, [string]>(
          "SELECT max(ordinal)+1 AS next FROM runner_stack_watch_targets WHERE watch_id=?",
        )
        .get(watchID)?.next ?? 0
    db.query(
      `INSERT INTO runner_stack_watch_targets(watch_id,target_id,task_id,pull_request_number,ordinal,created_at)
       VALUES(?,?,?,?,?,?) ON CONFLICT(watch_id,target_id) DO UPDATE SET task_id=excluded.task_id,pull_request_number=excluded.pull_request_number`,
    ).run(watchID, input.targetID, input.taskID ?? null, number, ordinal, now)
  }

  private pullRequestNumberIn(
    db: Database,
    projectDirectory: string,
    targetID: string,
  ): number | undefined {
    const table = db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='code_review_integration_targets'",
      )
      .get()
    if (!table) return undefined
    const value = db
      .query<{ pull_request_json: string | null }, [string, string]>(
        "SELECT pull_request_json FROM code_review_integration_targets WHERE project_directory=? AND target_id=?",
      )
      .get(projectDirectory, targetID)?.pull_request_json
    if (!value) return undefined
    try {
      const parsed = JSON.parse(value) as { number?: unknown }
      return typeof parsed.number === "number" && Number.isSafeInteger(parsed.number)
        ? parsed.number
        : undefined
    } catch {
      return undefined
    }
  }

  read(
    projectDirectory: string,
    repository: string,
    stackNumber: number,
  ): StackWatchRow | undefined {
    return this.repository.read(
      (db) =>
        db
          .query<StackWatchRow, [string, string, number]>(
            `SELECT ${selectColumns()} FROM runner_stack_watches WHERE project_directory=? AND repository=? AND stack_number=?`,
          )
          .get(projectDirectory, repository, stackNumber) ?? undefined,
    )
  }

  readForTask(projectDirectory: string, targetID: string): StackTaskSummary | undefined {
    return this.repository.read((db) => readStackTaskIn(db, projectDirectory, targetID))
  }

  readForTarget(projectDirectory: string, targetID: string): StackWatchRow | undefined {
    return this.repository.read((db) => watchForTarget(db, projectDirectory, targetID))
  }

  readMergeClaim(projectDirectory: string, targetID: string): StackMergeClaim | undefined {
    return this.repository.read((db) => {
      const watch = requireWatch(db, projectDirectory, targetID)
      return mergeClaimIn(db, projectDirectory, watch.repository, watch.stackNumber)
    })
  }

  select(
    projectDirectory: string,
    targetID: string,
    selection: {
      mode: StackWatchMode
      through: number | null
      members: readonly SelectedStackMember[]
    },
    now = Date.now(),
  ): StackWatchRow {
    return this.repository.atomic((db) => {
      const watch = requireWatch(db, projectDirectory, targetID)
      requireIdleMerge(db, watch)
      db.query(
        "UPDATE runner_stack_watches SET mode=?,selected_through=?,selected_members_json=?,updated_at=? WHERE id=?",
      ).run(selection.mode, selection.through, JSON.stringify(selection.members), now, watch.id)
      return rowIn(db, watch.id)!
    })
  }

  clearSelection(
    projectDirectory: string,
    targetID: string,
    confirmedFailure = false,
    now = Date.now(),
  ): void {
    this.repository.atomic((db) => {
      const watch = requireWatch(db, projectDirectory, targetID)
      if (confirmedFailure) {
        const claim = db
          .query<{ state: string }, [string, string, number]>(
            "SELECT state FROM runner_stack_merge_claims WHERE project_directory=? AND repository=? AND stack_number=?",
          )
          .get(projectDirectory, watch.repository, watch.stackNumber)
        if (claim) mergeIntentTransition(claim.state, "DISPOSED")
        db.query(
          `DELETE FROM runner_stack_merge_claims WHERE project_directory=? AND repository=? AND stack_number=?
          AND (state<>'claimed' OR lease_expires_at<=?)`,
        ).run(projectDirectory, watch.repository, watch.stackNumber, now)
      }
      requireIdleMerge(db, watch)
      db.query(
        "UPDATE runner_stack_watches SET selected_through=NULL, selected_members_json=NULL,updated_at=? WHERE id=?",
      ).run(now, watch.id)
    })
  }

  claimMerge(
    projectDirectory: string,
    targetID: string,
    selection: {
      mode: StackWatchMode
      through: number | null
      members: readonly SelectedStackMember[]
    },
    owner: string,
    now = Date.now(),
    leaseMs = 120_000,
  ): void {
    this.repository.atomic((db) => {
      const watch = requireWatch(db, projectDirectory, targetID)
      requireIdleMerge(db, watch)
      if (
        watch.mode !== selection.mode ||
        watch.selectedThrough !== selection.through ||
        JSON.stringify(watch.selectedMembers) !== JSON.stringify(selection.members)
      )
        throw new Error("The Architect changed the merge selection. Inspect its current scope.")
      const changed = db
        .query<{ number: number }, [string, string, string]>(
          `SELECT json_extract(member.value,'$.number') AS number FROM json_each(?) member
         JOIN code_review_integration_targets t ON t.project_directory=? AND t.repository=?
           AND json_extract(t.pull_request_json,'$.number')=json_extract(member.value,'$.number')
         LEFT JOIN runner_publications p ON p.project_directory=t.project_directory AND p.target_id=t.target_id
         WHERE t.branch<>json_extract(member.value,'$.branch') OR t.observed_head<>json_extract(member.value,'$.head')
           OR (p.reviewed_commit IS NOT NULL AND p.reviewed_commit<>json_extract(member.value,'$.head'))
         LIMIT 1`,
        )
        .get(JSON.stringify(selection.members), projectDirectory, watch.repository)
      if (changed)
        throw new Error(
          `PR #${changed.number} no longer matches its enrolled reviewed commit. Reconcile its task before merging.`,
        )
      db.query(
        `INSERT INTO runner_stack_merge_claims(project_directory,repository,stack_number,target_id,state,selection,
        selected_through,members_json,owner,lease_expires_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        projectDirectory,
        watch.repository,
        watch.stackNumber,
        targetID,
        mergeIntentTransition("idle", "SEND"),
        selection.mode,
        selection.through,
        JSON.stringify(selection.members),
        owner,
        now + leaseMs,
        now,
        now,
      )
    })
  }

  finishMerge(
    projectDirectory: string,
    targetID: string,
    owner: string,
    state: "pending" | "submitted",
    error: string | null,
    now = Date.now(),
  ): void {
    this.repository.atomic((db) => {
      const watch = requireWatch(db, projectDirectory, targetID)
      db.query(
        `UPDATE runner_stack_merge_claims SET state=?,error=?,updated_at=?,owner=NULL,lease_expires_at=NULL
         WHERE project_directory=? AND repository=? AND stack_number=? AND state='claimed' AND owner=?`,
      ).run(
        mergeIntentTransition("claimed", state === "pending" ? "UNKNOWN" : "ACK"),
        error,
        now,
        projectDirectory,
        watch.repository,
        watch.stackNumber,
        owner,
      )
    })
  }

  due(owner: string, now: number, leaseMs: number, limit: number): StackWatchRow[] {
    return this.repository.atomic((db) => {
      const rows = db
        .query<StackWatchRow, [string, number, number, number]>(
          `SELECT ${selectColumns()} FROM runner_stack_watches WHERE project_directory=? AND next_attempt_at<=? AND (state IN ('queued','ready','retrying') OR (state='polling' AND lease_expires_at<=?)) ORDER BY next_attempt_at,id LIMIT ?`,
        )
        .all(this.repository.projectDirectory, now, now, limit)
      const claimed: StackWatchRow[] = []
      for (const row of rows) {
        const state =
          row.state === "polling"
            ? stackWatchTransition("polling", { type: "LEASE_EXPIRED" })
            : row.state
        const nextState = stackWatchTransition(state, { type: "CLAIM" })
        const changed = db
          .query(
            `UPDATE runner_stack_watches SET state=?,lease_owner=?,lease_expires_at=?,updated_at=? WHERE id=? AND (state IN ('queued','ready','retrying') OR (state='polling' AND lease_expires_at<=?))`,
          )
          .run(nextState, owner, now + leaseMs, now, row.id, now)
        if (changed.changes)
          claimed.push({
            ...row,
            state: nextState,
            leaseOwner: owner,
            leaseExpiresAt: now + leaseMs,
          })
      }
      return claimed
    })
  }

  recordObserved(
    owner: string,
    watchID: string,
    members: readonly StackMemberRow[],
    now = Date.now(),
    stack?: { trunk: string; trunkHead?: string },
  ): boolean {
    return this.repository.atomic((db) => {
      const row = db
        .query<
          {
            state: StackWatchState
            lease_owner: string | null
            repository: string
            projectDirectory: string
            stackNumber: number
          },
          [string]
        >(
          "SELECT state,lease_owner,repository,project_directory AS projectDirectory,stack_number AS stackNumber FROM runner_stack_watches WHERE id=?",
        )
        .get(watchID)
      if (!row || row.lease_owner !== owner || row.state !== "polling") return false
      let observationError: string | null = null
      if (stack) {
        observationError = reconcileStackWatchIn({
          db,
          projectDirectory: this.repository.projectDirectory,
          repository: row.repository,
          trunk: stack.trunk,
          trunkHead: stack.trunkHead,
          members,
          now,
        })
      }
      const claim = db
        .query<{ members_json: string; state: string }, [string, string, number]>(
          "SELECT state,members_json FROM runner_stack_merge_claims WHERE project_directory=? AND repository=? AND stack_number=?",
        )
        .get(row.projectDirectory, row.repository, row.stackNumber)
      if (claim) {
        const selected: SelectedStackMember[] = JSON.parse(claim.members_json)
        if (
          selected.length &&
          selected.every((saved) =>
            members.some(
              (m) =>
                m.number === saved.number &&
                m.headRefOid === saved.head &&
                m.state === "MERGED" &&
                m.mergedAt,
            ),
          )
        ) {
          mergeIntentTransition(claim.state, "LANDED")
          db.query(
            "DELETE FROM runner_stack_merge_claims WHERE project_directory=? AND repository=? AND stack_number=?",
          ).run(row.projectDirectory, row.repository, row.stackNumber)
          db.query(
            "UPDATE runner_stack_watches SET selected_through=NULL,selected_members_json=NULL WHERE id=?",
          ).run(watchID)
        }
      }
      const terminal = members.length > 0 && members.every((member) => member.state !== "OPEN")
      const state = stackWatchTransition("polling", { type: terminal ? "TERMINAL" : "OBSERVED" })
      db.query("DELETE FROM runner_stack_watch_members WHERE watch_id=?").run(watchID)
      const insert = db.query(
        "INSERT INTO runner_stack_watch_members(watch_id,pull_request_number,state,merged_at,head_ref_name,head_ref_oid,base_ref_name,base_ref_oid,observed_at) VALUES(?,?,?,?,?,?,?,?,?)",
      )
      for (const member of members)
        insert.run(
          watchID,
          member.number,
          member.state,
          member.mergedAt,
          member.headRefName,
          member.headRefOid,
          member.baseRefName,
          member.baseRefOid ?? null,
          now,
        )
      db.query(
        "UPDATE runner_stack_watches SET state=?,attempts=0,last_error=?,last_observed_at=?,lease_owner=NULL,lease_expires_at=NULL,next_attempt_at=?,updated_at=? WHERE id=? AND lease_owner=?",
      ).run(state, observationError, now, now + 60_000, now, watchID, owner)
      return true
    })
  }

  recordFailure(owner: string, watchID: string, error: unknown, now = Date.now()): boolean {
    return this.repository.atomic((db) => {
      const row = db
        .query<{ attempts: number; state: StackWatchState; lease_owner: string | null }, [string]>(
          "SELECT attempts,state,lease_owner FROM runner_stack_watches WHERE id=?",
        )
        .get(watchID)
      if (!row || row.lease_owner !== owner || row.state !== "polling") return false
      const state = stackWatchTransition("polling", { type: "RETRY" })
      const attempts = row.attempts + 1
      const delay = Math.min(15 * 60_000, 5_000 * 2 ** Math.min(attempts - 1, 7))
      db.query(
        "UPDATE runner_stack_watches SET state=?,attempts=?,last_error=?,next_attempt_at=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=? WHERE id=? AND lease_owner=?",
      ).run(
        state,
        attempts,
        String(error instanceof Error ? error.message : error).slice(0, 600),
        now + delay,
        now,
        watchID,
        owner,
      )
      return true
    })
  }

  nextWakeAt(): number | undefined {
    return this.repository.read(
      (db) =>
        db
          .query<{ at: number | null }, [string]>(
            "SELECT min(CASE WHEN state='polling' THEN lease_expires_at ELSE next_attempt_at END) AS at FROM runner_stack_watches WHERE project_directory=? AND state IN ('queued','ready','retrying','polling')",
          )
          .get(this.repository.projectDirectory)?.at ?? undefined,
    )
  }
}

export type StackTaskSummary = {
  watchID: string
  stackNumber: number
  mode: StackWatchMode
  selectedThrough: number | null
  selectedMembers: Array<{ number: number; branch: string; head: string }> | null
  selectedUpper: number | null
  taskID: string | null
  targetID: string | null
  status: "open" | "merged" | "closed" | "unobserved"
  topPullRequest: number | null
  memberPullRequest: number | null
  memberState: StackMemberState | null
  topState: StackMemberState | null
  watchState: StackWatchState
  lastError: string | null
  nextAttemptAt: number
  lastObservedAt: number | null
}

export function readStackTaskIn(
  db: Database,
  projectDirectory: string,
  targetID: string,
): StackTaskSummary | undefined {
  const watchTable = db
    .query<{ present: number }, []>(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='runner_stack_watches'",
    )
    .get()
  const memberTable = db
    .query<{ present: number }, []>(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='runner_stack_watch_members'",
    )
    .get()
  if (!watchTable || !memberTable) return undefined
  const watchTargetTable = db
    .query<{ present: number }, []>(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='runner_stack_watch_targets'",
    )
    .get()
  const binding = watchTargetTable
    ? db
        .query<
          { watch_id: string; task_id: string | null; pull_request_number: number },
          [string, string]
        >(
          `SELECT watch_id,task_id,pull_request_number FROM runner_stack_watch_targets
           WHERE target_id=? AND watch_id IN (SELECT id FROM runner_stack_watches WHERE project_directory=?)`,
        )
        .get(targetID, projectDirectory)
    : undefined
  const row = binding
    ? db
        .query<StackWatchRow, [string]>(
          `SELECT ${selectColumns()} FROM runner_stack_watches WHERE id=?`,
        )
        .get(binding.watch_id)
    : db
        .query<StackWatchRow, [string, string]>(
          `SELECT ${selectColumns()} FROM runner_stack_watches WHERE project_directory=? AND target_id=?`,
        )
        .get(projectDirectory, targetID)
  if (!row) return undefined
  const targetPullRequest = binding?.pull_request_number
  const member =
    targetPullRequest === undefined
      ? undefined
      : db
          .query<StackMemberRow, [string, number]>(
            `SELECT watch_id AS watchID,pull_request_number AS number,state,merged_at AS mergedAt,head_ref_name AS headRefName,head_ref_oid AS headRefOid,base_ref_name AS baseRefName,base_ref_oid AS baseRefOid,observed_at AS observedAt FROM runner_stack_watch_members WHERE watch_id=? AND pull_request_number=? LIMIT 1`,
          )
          .get(row.id, targetPullRequest)
  const top = db
    .query<StackMemberRow, [string]>(
      `SELECT watch_id AS watchID,pull_request_number AS number,state,merged_at AS mergedAt,head_ref_name AS headRefName,head_ref_oid AS headRefOid,base_ref_name AS baseRefName,base_ref_oid AS baseRefOid,observed_at AS observedAt FROM runner_stack_watch_members WHERE watch_id=? ORDER BY rowid DESC LIMIT 1`,
    )
    .get(row.id)
  const selectedMembers: SelectedStackMember[] | null = row.selectedMembersJSON
    ? JSON.parse(row.selectedMembersJSON)
    : null
  return {
    watchID: row.id,
    stackNumber: row.stackNumber,
    mode: row.mode,
    selectedThrough: row.selectedThrough,
    selectedMembers,
    selectedUpper: selectedMembers?.at(-1)?.number ?? null,
    taskID: binding?.task_id ?? (row.targetID === targetID ? row.taskID : null) ?? null,
    targetID,
    status:
      member?.state === "MERGED"
        ? "merged"
        : member?.state === "CLOSED"
          ? "closed"
          : member
            ? "open"
            : "unobserved",
    topPullRequest: top?.number ?? null,
    memberPullRequest: targetPullRequest ?? null,
    memberState: member?.state ?? null,
    topState: top?.state ?? null,
    watchState: row.state,
    lastError: row.lastError,
    nextAttemptAt: row.nextAttemptAt,
    lastObservedAt: row.lastObservedAt,
  }
}
