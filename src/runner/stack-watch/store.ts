import type { Database } from "bun:sqlite"
import { randomUUID } from "node:crypto"
import type { TaskRepository } from "../../storage.ts"
import { mergeIntentTransition, stackWatchTransition, type StackWatchState } from "./machine.ts"
import { reconcileStackWatchIn } from "./reconcile.ts"
import type { PullRequestSnapshot } from "./host.ts"
import type { StackWatchMembershipChange } from "./membership.ts"
import { acceptAutoMergeStackIn } from "../pr-delivery/auto-merge-attention.ts"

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
  selectedTrunk: string | null
  selectedMembers: SelectedStackMember[] | null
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

export type SelectedStackMember = {
  number: number
  branch: string
  head: string
  base?: string
  baseHead?: string
  predecessor?: number | null
}

export type SelectedStackForTarget = {
  taskID: string
  pullRequestNumber: number
  remote: string
  repository: string
  stackNumber: number
  trunk: string
  members: SelectedStackMember[]
}

export type StackMergeClaim = {
  targetID: string
  state: "claimed" | "pending" | "submitted" | "hold"
  autoMergeActionID: string | null
  members: SelectedStackMember[]
  selection: "top" | "through"
  through: number | null
  trunk: string | null
  result: string | null
  error: string | null
}

export type StackWatchMembershipInput = {
  projectDirectory: string
  targetID: string
  taskID: string
  remote: string
  repository: string
  pullRequestNumber: number
  change: StackWatchMembershipChange
  now?: number
}

function selectedMembersLanded(
  selected: readonly SelectedStackMember[],
  observed: readonly StackMemberRow[],
  trunk: string | null,
): boolean {
  if (!selected.length || !trunk) return false
  return selected.every((saved, index) => {
    const actualIndex = observed.findIndex((member) => member.number === saved.number)
    const actual = actualIndex < 0 ? undefined : observed[actualIndex]
    const predecessor = index === 0 ? null : selected[index - 1]?.number
    if (
      !actual ||
      actual.state !== "MERGED" ||
      !actual.mergedAt ||
      actual.headRefOid !== saved.head ||
      !saved.base ||
      saved.predecessor !== predecessor
    )
      return false
    if (index > 0 && observed[actualIndex - 1]?.number !== predecessor) return false
    if (index === 0 && actual.baseRefName !== trunk) return false
    const immediateParentBranch = index > 0 ? observed[actualIndex - 1]?.headRefName : undefined
    if (
      actual.baseRefName === saved.base &&
      (index === 0 || actual.baseRefName === immediateParentBranch)
    )
      return true
    return (
      index > 0 &&
      saved.base === immediateParentBranch &&
      actual.baseRefName === trunk &&
      observed.some(
        (member) =>
          member.number === predecessor && member.state === "MERGED" && Boolean(member.mergedAt),
      )
    )
  })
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
        selected_trunk: string | null
        auto_merge_action_id: string | null
        members_json: string
        result_json: string | null
        error: string | null
      },
      [string, string, number]
    >(
      `SELECT target_id,state,selection,selected_through,selected_trunk,auto_merge_action_id,
              members_json,result_json,error
       FROM runner_stack_merge_claims
       WHERE project_directory=? AND repository=? AND stack_number=?`,
    )
    .get(projectDirectory, repository, stackNumber)
  if (!row) return undefined
  return {
    targetID: row.target_id,
    state: row.state,
    autoMergeActionID: row.auto_merge_action_id,
    members: JSON.parse(row.members_json) as SelectedStackMember[],
    selection: row.selection,
    through: row.selected_through,
    trunk: row.selected_trunk,
    result: row.result_json,
    error: row.error,
  }
}

function landedStackMemberMatches(
  saved: SelectedStackMember,
  trunk: string,
  byNumber: ReadonlyMap<number, PullRequestSnapshot>,
): boolean {
  const actual = byNumber.get(saved.number)
  if (
    !actual ||
    actual.state !== "MERGED" ||
    !actual.mergedAt ||
    actual.branch !== saved.branch ||
    actual.head !== saved.head ||
    !saved.base
  )
    return false
  if (actual.base === saved.base) return true
  if (actual.base !== trunk || saved.predecessor === null || saved.predecessor === undefined)
    return false
  const predecessor = byNumber.get(saved.predecessor)
  return predecessor?.state === "MERGED" && Boolean(predecessor.mergedAt)
}

function exactLandedStackChain(
  claim: StackMergeClaim,
  observations: readonly PullRequestSnapshot[],
): boolean {
  const trunk = claim.trunk
  if (!trunk || observations.length !== claim.members.length) return false
  const byNumber = new Map(observations.map((observation) => [observation.number, observation]))
  const authorizedChain = claim.members.every((saved, index) => {
    const predecessor = index === 0 ? null : claim.members[index - 1]?.number
    const expectedBase = index === 0 ? trunk : claim.members[index - 1]?.branch
    return saved.predecessor === predecessor && saved.base === expectedBase
  })
  return (
    authorizedChain &&
    claim.members.every((saved) => landedStackMemberMatches(saved, trunk, byNumber))
  )
}

function watchForClaimTarget(db: Database, projectDirectory: string, targetID: string) {
  const claim = db
    .query<{ repository: string; stackNumber: number }, [string, string]>(
      `SELECT repository,stack_number AS stackNumber FROM runner_stack_merge_claims
       WHERE project_directory=? AND target_id=? LIMIT 1`,
    )
    .get(projectDirectory, targetID)
  if (!claim) return undefined
  return db
    .query<StackWatchRow, [string, string, number]>(
      `SELECT ${selectColumns()} FROM runner_stack_watches
       WHERE project_directory=? AND repository=? AND stack_number=? LIMIT 1`,
    )
    .get(projectDirectory, claim.repository, claim.stackNumber)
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
      selected_trunk TEXT,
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
      selected_trunk TEXT,
      auto_merge_action_id TEXT,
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
  if (!watchColumns.has("selected_trunk"))
    db.exec("ALTER TABLE runner_stack_watches ADD COLUMN selected_trunk TEXT")
  const claimColumns = new Set(
    db
      .query<{ name: string }, []>("PRAGMA table_info('runner_stack_merge_claims')")
      .all()
      .map((column) => column.name),
  )
  if (!claimColumns.has("selected_trunk"))
    db.exec("ALTER TABLE runner_stack_merge_claims ADD COLUMN selected_trunk TEXT")
  if (!claimColumns.has("auto_merge_action_id"))
    db.exec("ALTER TABLE runner_stack_merge_claims ADD COLUMN auto_merge_action_id TEXT")
  const memberColumns = new Set(
    db
      .query<{ name: string }, []>("PRAGMA table_info('runner_stack_watch_members')")
      .all()
      .map((column) => column.name),
  )
  if (!memberColumns.has("base_ref_oid"))
    db.exec("ALTER TABLE runner_stack_watch_members ADD COLUMN base_ref_oid TEXT")
  db.query(
    `UPDATE runner_stack_watches AS w SET state=?, next_attempt_at=0
     WHERE w.state='terminal' AND EXISTS (
       SELECT 1 FROM runner_stack_merge_claims AS c
       WHERE c.project_directory=w.project_directory AND c.repository=w.repository AND c.stack_number=w.stack_number
     )`,
  ).run(stackWatchTransition("terminal", { type: "WAKE" }))
}

function selectColumns() {
  return `id,project_directory AS projectDirectory,task_id AS taskID,target_id AS targetID,
    remote,repository,stack_number AS stackNumber,mode,selected_through AS selectedThrough,
    selected_trunk AS selectedTrunk,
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
  if (binding) return rowIn(db, binding.id)
  const direct = db
    .query<{ id: string }, [string, string]>(
      `SELECT id FROM runner_stack_watches
       WHERE project_directory=? AND target_id=? LIMIT 1`,
    )
    .get(project, targetID)
  return direct ? rowIn(db, direct.id) : undefined
}

export function readSelectedStackForTargetIn(
  db: Database,
  projectDirectory: string,
  targetID: string,
): SelectedStackForTarget | undefined {
  if (
    !db
      .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_stack_watch_targets'")
      .get()
  )
    return undefined
  const watch = watchForTarget(db, projectDirectory, targetID)
  if (!watch?.selectedTrunk || !watch.selectedMembers?.length) return undefined
  const binding = db
    .query<{ taskID: string | null; pullRequestNumber: number }, [string, string]>(
      `SELECT task_id AS taskID,pull_request_number AS pullRequestNumber
       FROM runner_stack_watch_targets WHERE watch_id=? AND target_id=? LIMIT 1`,
    )
    .get(watch.id, targetID)
  if (!binding?.taskID) return undefined
  return {
    taskID: binding.taskID,
    pullRequestNumber: binding.pullRequestNumber,
    remote: watch.remote,
    repository: watch.repository,
    stackNumber: watch.stackNumber,
    trunk: watch.selectedTrunk,
    members: watch.selectedMembers,
  }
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

  wakeTerminal(watchID: string, now: number): boolean {
    return this.repository.atomic(
      (db) =>
        db
          .query(
            "UPDATE runner_stack_watches SET state=?,next_attempt_at=?,updated_at=? WHERE id=? AND state='terminal'",
          )
          .run(stackWatchTransition("terminal", { type: "WAKE" }), now, now, watchID).changes > 0,
    )
  }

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
          `UPDATE runner_stack_watches SET task_id=COALESCE(?,task_id),target_id=COALESCE(?,target_id),remote=?,mode=?,selected_through=?,selected_trunk=?,selected_members_json=?,next_attempt_at=?,state=?,last_error=NULL,lease_owner=?,lease_expires_at=?,updated_at=? WHERE id=?`,
        ).run(
          input.taskID ?? null,
          input.targetID ?? null,
          input.remote,
          input.mode ?? previous.mode,
          input.selectedThrough ?? previous.selectedThrough,
          previous.selectedTrunk,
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
        `INSERT INTO runner_stack_watches(id,project_directory,task_id,target_id,remote,repository,stack_number,mode,selected_through,selected_trunk,selected_members_json,state,next_attempt_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?, 'queued',?,?,?)`,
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

  synchronizeMembership(input: StackWatchMembershipInput): boolean {
    if (input.change.kind === "unchanged") return false
    const now = input.now ?? Date.now()
    return this.repository.atomic((db) => {
      const previousStackNumber =
        "previousStackNumber" in input.change ? input.change.previousStackNumber : undefined
      const previous = watchForTarget(db, input.projectDirectory, input.targetID)
      if (
        previousStackNumber !== undefined &&
        previous &&
        previous.stackNumber !== previousStackNumber
      )
        return false
      if (!previous && input.change.kind === "detach") return false
      if (previous && input.change.kind === "attach") return false

      if (previous) {
        db.query("DELETE FROM runner_stack_watch_targets WHERE watch_id=? AND target_id=?").run(
          previous.id,
          input.targetID,
        )
        db.query(
          "UPDATE runner_stack_watches SET target_id=NULL,task_id=NULL WHERE id=? AND target_id=?",
        ).run(previous.id, input.targetID)
        const hasClaim = Boolean(
          db
            .query(
              `SELECT 1 FROM runner_stack_merge_claims
               WHERE project_directory=? AND repository=? AND stack_number=? LIMIT 1`,
            )
            .get(input.projectDirectory, previous.repository, previous.stackNumber),
        )
        const selectionIncludesTarget =
          previous.selectedMembers?.some((member) => member.number === input.pullRequestNumber) ??
          false
        db.query(
          `UPDATE runner_stack_watches
           SET selected_through=NULL,selected_trunk=NULL,selected_members_json=NULL,updated_at=?
           WHERE id=? AND ?=1 AND ?=0`,
        ).run(now, previous.id, selectionIncludesTarget ? 1 : 0, hasClaim ? 1 : 0)
        const replacement = db
          .query<{ targetID: string; taskID: string | null }, [string]>(
            `SELECT target_id AS targetID,task_id AS taskID
             FROM runner_stack_watch_targets WHERE watch_id=? ORDER BY ordinal LIMIT 1`,
          )
          .get(previous.id)
        if (replacement) {
          db.query("UPDATE runner_stack_watches SET target_id=?,task_id=? WHERE id=?").run(
            replacement.targetID,
            replacement.taskID,
            previous.id,
          )
        } else if (!hasClaim) {
          db.query("DELETE FROM runner_stack_watch_members WHERE watch_id=?").run(previous.id)
          db.query("DELETE FROM runner_stack_watches WHERE id=?").run(previous.id)
        }
      }

      if (input.change.kind === "detach") return true
      if (input.change.kind !== "rebind" && input.change.kind !== "attach") return false
      const nextStackNumber = input.change.nextStackNumber

      let next = db
        .query<StackWatchRow, [string, string, number]>(
          `SELECT ${selectColumns()} FROM runner_stack_watches
           WHERE project_directory=? AND repository=? AND stack_number=? LIMIT 1`,
        )
        .get(input.projectDirectory, input.repository, nextStackNumber)
      if (!next) {
        const id = randomUUID()
        db.query(
          `INSERT INTO runner_stack_watches(
             id,project_directory,task_id,target_id,remote,repository,stack_number,mode,
             selected_through,selected_trunk,selected_members_json,state,next_attempt_at,
             created_at,updated_at
           ) VALUES(?,?,?,?,?,?,?,'top',NULL,NULL,NULL,'queued',?,?,?)`,
        ).run(
          id,
          input.projectDirectory,
          input.taskID,
          input.targetID,
          input.remote,
          input.repository,
          nextStackNumber,
          now,
          now,
          now,
        )
        next = rowIn(db, id)!
      } else if (next.state === "terminal") {
        db.query(
          "UPDATE runner_stack_watches SET state='queued',next_attempt_at=?,last_error=NULL,updated_at=? WHERE id=?",
        ).run(now, now, next.id)
      }
      db.query(
        `DELETE FROM runner_stack_watch_targets
         WHERE target_id=? AND watch_id<>?`,
      ).run(input.targetID, next.id)
      const ordinal =
        db
          .query<{ next: number | null }, [string]>(
            "SELECT max(ordinal)+1 AS next FROM runner_stack_watch_targets WHERE watch_id=?",
          )
          .get(next.id)?.next ?? 0
      db.query(
        `INSERT INTO runner_stack_watch_targets(watch_id,target_id,task_id,pull_request_number,ordinal,created_at)
         VALUES(?,?,?,?,?,?)
         ON CONFLICT(watch_id,target_id) DO UPDATE SET task_id=excluded.task_id,pull_request_number=excluded.pull_request_number`,
      ).run(next.id, input.targetID, input.taskID, input.pullRequestNumber, ordinal, now)
      db.query(
        `UPDATE runner_stack_watches SET target_id=COALESCE(target_id,?),task_id=COALESCE(task_id,?),updated_at=? WHERE id=?`,
      ).run(input.targetID, input.taskID, now, next.id)
      return true
    })
  }

  readMergeClaim(projectDirectory: string, targetID: string): StackMergeClaim | undefined {
    return this.repository.read((db) => {
      const watch =
        watchForClaimTarget(db, projectDirectory, targetID) ??
        watchForTarget(db, projectDirectory, targetID)
      if (!watch) return undefined
      return mergeClaimIn(db, projectDirectory, watch.repository, watch.stackNumber)
    })
  }

  readMergeClaimForWatch(
    projectDirectory: string,
    repository: string,
    stackNumber: number,
  ): StackMergeClaim | undefined {
    return this.repository.read((db) => mergeClaimIn(db, projectDirectory, repository, stackNumber))
  }

  select(
    projectDirectory: string,
    targetID: string,
    selection: {
      mode: StackWatchMode
      through: number | null
      members: readonly SelectedStackMember[]
    },
    trunk: string,
    now = Date.now(),
  ): StackWatchRow {
    return this.repository.atomic((db) => {
      const watch = requireWatch(db, projectDirectory, targetID)
      requireIdleMerge(db, watch)
      db.query(
        "UPDATE runner_stack_watches SET mode=?,selected_through=?,selected_trunk=?,selected_members_json=?,updated_at=? WHERE id=?",
      ).run(
        selection.mode,
        selection.through,
        trunk,
        JSON.stringify(selection.members),
        now,
        watch.id,
      )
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
      const watch =
        watchForClaimTarget(db, projectDirectory, targetID) ??
        watchForTarget(db, projectDirectory, targetID)
      if (!watch) return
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
        "UPDATE runner_stack_watches SET selected_through=NULL,selected_trunk=NULL,selected_members_json=NULL,updated_at=? WHERE id=?",
      ).run(now, watch.id)
    })
  }

  claimMerge(
    projectDirectory: string,
    targetID: string,
    selection: {
      mode: StackWatchMode
      through: number | null
      trunk: string
      members: readonly SelectedStackMember[]
      autoMergeActionID?: string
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
        watch.selectedTrunk !== selection.trunk ||
        !watch.selectedTrunk ||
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
      const overlap = db
        .query<{ stack_number: number; number: number }, [string, string, number, string]>(
          `SELECT c.stack_number AS stack_number,json_extract(member.value,'$.number') AS number
           FROM runner_stack_merge_claims c,json_each(c.members_json) member
           WHERE c.project_directory=? AND c.repository=? AND c.stack_number<>?
             AND c.state IN ('claimed','pending','submitted','hold')
             AND json_extract(member.value,'$.number') IN
               (SELECT json_extract(value,'$.number') FROM json_each(?))
           LIMIT 1`,
        )
        .get(
          projectDirectory,
          watch.repository,
          watch.stackNumber,
          JSON.stringify(selection.members),
        )
      if (overlap)
        throw new Error(
          `PR #${overlap.number} is already part of another outstanding stack merge claim; reconcile that group before selecting it here.`,
        )
      db.query(
        `INSERT INTO runner_stack_merge_claims(project_directory,repository,stack_number,target_id,state,selection,
        selected_through,selected_trunk,members_json,auto_merge_action_id,owner,lease_expires_at,
        created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        projectDirectory,
        watch.repository,
        watch.stackNumber,
        targetID,
        mergeIntentTransition("idle", "SEND"),
        selection.mode,
        selection.through,
        watch.selectedTrunk,
        JSON.stringify(selection.members),
        selection.autoMergeActionID ?? null,
        owner,
        now + leaseMs,
        now,
        now,
      )
    })
  }

  beginMergeSubmission(
    projectDirectory: string,
    targetID: string,
    owner: string,
    now = Date.now(),
  ): void {
    this.repository.atomic((db) => {
      const claim = db
        .query<{ state: string }, [string, string, string]>(
          `SELECT state FROM runner_stack_merge_claims
           WHERE project_directory=? AND target_id=? AND owner=?`,
        )
        .get(projectDirectory, targetID, owner)
      if (!claim || claim.state !== "claimed")
        throw new Error("The stack merge claim is no longer current.")
      db.query(
        `UPDATE runner_stack_merge_claims SET state=?,updated_at=?
         WHERE project_directory=? AND target_id=? AND owner=? AND state='claimed'`,
      ).run(mergeIntentTransition("claimed", "UNKNOWN"), now, projectDirectory, targetID, owner)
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
      const claim = db
        .query<{ state: "claimed" | "pending" }, [string, string, string]>(
          `SELECT state FROM runner_stack_merge_claims
           WHERE project_directory=? AND target_id=? AND owner=?`,
        )
        .get(projectDirectory, targetID, owner)
      if (!claim) return
      const nextState =
        state === "submitted"
          ? mergeIntentTransition(claim.state, "ACK")
          : claim.state === "claimed"
            ? mergeIntentTransition(claim.state, "UNKNOWN")
            : claim.state
      db.query(
        `UPDATE runner_stack_merge_claims SET state=?,error=?,updated_at=?,owner=NULL,lease_expires_at=NULL
         WHERE project_directory=? AND target_id=? AND state=? AND owner=?`,
      ).run(nextState, error, now, projectDirectory, targetID, claim.state, owner)
    })
  }

  resolveSubmittedMerge(
    projectDirectory: string,
    targetID: string,
    observations: readonly PullRequestSnapshot[],
    now = Date.now(),
    expectedWatchID?: string,
  ): boolean {
    return this.repository.atomic((db) => {
      const watch = expectedWatchID
        ? rowIn(db, expectedWatchID)
        : (watchForClaimTarget(db, projectDirectory, targetID) ??
          watchForTarget(db, projectDirectory, targetID))
      if (!watch || watch.projectDirectory !== projectDirectory) return false
      if (expectedWatchID !== undefined && watch.id !== expectedWatchID) return false
      const claim = mergeClaimIn(db, projectDirectory, watch.repository, watch.stackNumber)
      if (!claim || claim.state === "hold") return false
      if (claim.autoMergeActionID && claim.state === "claimed") return false
      if (!exactLandedStackChain(claim, observations)) return false
      if (claim.autoMergeActionID)
        acceptAutoMergeStackIn(
          db,
          projectDirectory,
          watch.repository,
          claim.autoMergeActionID,
          observations,
          now,
        )
      mergeIntentTransition(claim.state, "LANDED")
      db.query(
        "DELETE FROM runner_stack_merge_claims WHERE project_directory=? AND repository=? AND stack_number=?",
      ).run(projectDirectory, watch.repository, watch.stackNumber)
      db.query(
        "UPDATE runner_stack_watches SET selected_through=NULL,selected_trunk=NULL,selected_members_json=NULL,updated_at=? WHERE id=?",
      ).run(now, watch.id)
      return true
    })
  }

  retireLegacySubmittedMerge(
    projectDirectory: string,
    targetID: string,
    observations: readonly PullRequestSnapshot[],
    now = Date.now(),
    watchID?: string,
  ): boolean {
    return this.repository.atomic((db) => {
      const watch = watchID
        ? rowIn(db, watchID)
        : (watchForClaimTarget(db, projectDirectory, targetID) ??
          watchForTarget(db, projectDirectory, targetID))
      if (!watch || watch.projectDirectory !== projectDirectory) return false
      const claim = mergeClaimIn(db, projectDirectory, watch.repository, watch.stackNumber)
      if (!claim || claim.targetID !== targetID || claim.state === "hold") return false
      if (claim.trunk && claim.members.every((member) => member.base)) return false
      if (
        observations.length !== claim.members.length ||
        new Set(observations.map((observation) => observation.number)).size !== observations.length
      )
        return false
      const byNumber = new Map(observations.map((observation) => [observation.number, observation]))
      if (
        !claim.members.every((saved) => {
          const actual = byNumber.get(saved.number)
          return Boolean(
            actual &&
            actual.state === "MERGED" &&
            actual.mergedAt &&
            actual.branch === saved.branch &&
            actual.head === saved.head,
          )
        })
      )
        return false
      db.query(
        "DELETE FROM runner_stack_merge_claims WHERE project_directory=? AND repository=? AND stack_number=?",
      ).run(projectDirectory, watch.repository, watch.stackNumber)
      db.query(
        "UPDATE runner_stack_watches SET selected_through=NULL,selected_trunk=NULL,selected_members_json=NULL,last_error=NULL,updated_at=? WHERE id=?",
      ).run(now, watch.id)
      return true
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
        .query<
          { members_json: string; selected_trunk: string | null; state: string },
          [string, string, number]
        >(
          "SELECT state,members_json,selected_trunk FROM runner_stack_merge_claims WHERE project_directory=? AND repository=? AND stack_number=?",
        )
        .get(row.projectDirectory, row.repository, row.stackNumber)
      if (claim) {
        const selected: SelectedStackMember[] = JSON.parse(claim.members_json)
        if (
          claim.selected_trunk === stack?.trunk &&
          selectedMembersLanded(selected, members, claim.selected_trunk)
        ) {
          mergeIntentTransition(claim.state, "LANDED")
          db.query(
            "DELETE FROM runner_stack_merge_claims WHERE project_directory=? AND repository=? AND stack_number=?",
          ).run(row.projectDirectory, row.repository, row.stackNumber)
          db.query(
            "UPDATE runner_stack_watches SET selected_through=NULL,selected_trunk=NULL,selected_members_json=NULL WHERE id=?",
          ).run(watchID)
        }
      }
      const terminal =
        members.length > 0 &&
        members.every((member) => member.state !== "OPEN") &&
        (!claim || !mergeClaimIn(db, row.projectDirectory, row.repository, row.stackNumber))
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

  recordTerminal(owner: string, watchID: string, reason: string, now = Date.now()): boolean {
    return this.repository.atomic((db) => {
      const row = db
        .query<{ state: StackWatchState; lease_owner: string | null }, [string]>(
          "SELECT state,lease_owner FROM runner_stack_watches WHERE id=?",
        )
        .get(watchID)
      if (!row || row.lease_owner !== owner || row.state !== "polling") return false
      const state = stackWatchTransition("polling", { type: "TERMINAL" })
      db.query(
        "UPDATE runner_stack_watches SET state=?,last_error=?,lease_owner=NULL,lease_expires_at=NULL,next_attempt_at=?,updated_at=? WHERE id=? AND lease_owner=?",
      ).run(state, reason.slice(0, 600), now, now, watchID, owner)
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
  selectedTrunk: string | null
  selectedMembers: SelectedStackMember[] | null
  selectedUpper: number | null
  taskID: string | null
  targetID: string | null
  status: "open" | "merged" | "closed" | "unobserved"
  topPullRequest: number | null
  memberPullRequest: number | null
  predecessorPullRequest: number | null
  successorPullRequest: number | null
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
  const predecessorPullRequest = binding
    ? (db
        .query<{ number: number }, [string, string, string]>(
          `SELECT pull_request_number AS number FROM runner_stack_watch_targets
           WHERE watch_id=? AND ordinal < (SELECT ordinal FROM runner_stack_watch_targets WHERE watch_id=? AND target_id=? LIMIT 1)
           ORDER BY ordinal DESC LIMIT 1`,
        )
        .get(row.id, row.id, targetID)?.number ?? null)
    : null
  const successorPullRequest = binding
    ? (db
        .query<{ number: number }, [string, string, string]>(
          `SELECT pull_request_number AS number FROM runner_stack_watch_targets
           WHERE watch_id=? AND ordinal > (SELECT ordinal FROM runner_stack_watch_targets WHERE watch_id=? AND target_id=? LIMIT 1)
           ORDER BY ordinal LIMIT 1`,
        )
        .get(row.id, row.id, targetID)?.number ?? null)
    : null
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
    selectedTrunk: row.selectedTrunk,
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
    predecessorPullRequest,
    successorPullRequest,
    memberState: member?.state ?? null,
    topState: top?.state ?? null,
    watchState: row.state,
    lastError: row.lastError,
    nextAttemptAt: row.nextAttemptAt,
    lastObservedAt: row.lastObservedAt,
  }
}
