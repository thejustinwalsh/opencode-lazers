import type { Database } from "bun:sqlite"
import { schemaModules } from "../database-schema.ts"
import {
  registerLifecycleTransitions,
  type PlanningRunState,
  type PlanningState,
} from "../runner/lifecycle-machines.ts"
import type { TaskRepository } from "../storage.ts"
import {
  openRoleCompletion,
  readRoleCompletion,
  rebindRoleCompletion,
} from "../runner/role-completion.ts"
import type { CompletionJevRole } from "../runner/completion-jev.ts"

type Storage = Pick<TaskRepository, "read" | "atomic">

/** Planning tables and migrations; existing review history survives upgrades. */
export function installPlanningSchema(repository: TaskRepository): void {
  const module = schemaModules.planning
  repository.installSchema("planning", module.generation, module.tables, (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS planning_decisions (
        id TEXT PRIMARY KEY, project_key TEXT NOT NULL, session_id TEXT NOT NULL,
        message_id TEXT NOT NULL, created_at INTEGER NOT NULL, ask_text TEXT NOT NULL,
        ask_chars INTEGER NOT NULL, strategy TEXT, decider TEXT, decider_model TEXT,
        status TEXT NOT NULL CHECK(status IN ('decided','none','unavailable')),
        reason TEXT, size TEXT, scores_json TEXT, selected_json TEXT, threshold REAL,
        constants_json TEXT, model_ms INTEGER, elapsed_ms INTEGER, calls INTEGER,
        open_planning_ids_json TEXT, delivered_text TEXT, late_json TEXT, architect_json TEXT, observations_json TEXT,
        UNIQUE(session_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS planning_decision_nodes (
        decision_id TEXT NOT NULL, node_id TEXT NOT NULL, parent_id TEXT, depth INTEGER NOT NULL,
        span_start INTEGER, span_end INTEGER, kind TEXT, calls_json TEXT, outcome TEXT,
        input_tokens INTEGER, elapsed_ms INTEGER, PRIMARY KEY(decision_id, node_id)
      );
      CREATE TABLE IF NOT EXISTS planning_plannings (
        id TEXT PRIMARY KEY, project_key TEXT NOT NULL, project_directory TEXT NOT NULL,
        session_id TEXT NOT NULL, decision_id TEXT, title TEXT NOT NULL, state TEXT NOT NULL,
        revision INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        tasked_plan_id TEXT
      );
      CREATE INDEX IF NOT EXISTS planning_plannings_session ON planning_plannings(session_id);
      CREATE INDEX IF NOT EXISTS planning_plannings_native_page
        ON planning_plannings(project_key, session_id, created_at DESC, id);
      CREATE TABLE IF NOT EXISTS planning_revisions (
        planning_id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
        validation TEXT NOT NULL, field_hashes TEXT NOT NULL, author_session TEXT,
        created_at INTEGER NOT NULL, PRIMARY KEY(planning_id, revision)
      );
      CREATE TABLE IF NOT EXISTS planning_reviews (
        id TEXT PRIMARY KEY, planning_id TEXT NOT NULL, revision INTEGER NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('review','final')), selection_json TEXT NOT NULL,
        created_at INTEGER NOT NULL, settled_at INTEGER, returned_at INTEGER, notified_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS planning_reviews_planning ON planning_reviews(planning_id);
      CREATE INDEX IF NOT EXISTS planning_reviews_unsettled ON planning_reviews(created_at) WHERE settled_at IS NULL;
      CREATE INDEX IF NOT EXISTS planning_reviews_unreported ON planning_reviews(settled_at)
        WHERE settled_at IS NOT NULL AND returned_at IS NULL AND notified_at IS NULL;
      CREATE TABLE IF NOT EXISTS planning_runs (
        id TEXT PRIMARY KEY, review_id TEXT NOT NULL, agent TEXT NOT NULL, attempt INTEGER NOT NULL,
        session_id TEXT, state TEXT NOT NULL, prompt_message_id TEXT, started_at INTEGER NOT NULL,
        last_activity_at INTEGER, max_gap_ms INTEGER, ended_at INTEGER, reason TEXT, raw_reply TEXT,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, model_json TEXT,
        map_hash TEXT, map_tokens INTEGER, duration_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS planning_runs_review ON planning_runs(review_id);
      CREATE INDEX IF NOT EXISTS planning_runs_session ON planning_runs(session_id, state, review_id);
      CREATE TABLE IF NOT EXISTS planning_findings (
        id TEXT PRIMARY KEY, planning_id TEXT NOT NULL, review_id TEXT NOT NULL, run_id TEXT NOT NULL,
        source TEXT NOT NULL, agent_finding_id TEXT, revision INTEGER NOT NULL, draft_id TEXT,
        unit TEXT, field TEXT, severity TEXT, confidence TEXT, body TEXT NOT NULL,
        resolution TEXT NOT NULL DEFAULT 'open'
          CHECK(resolution IN ('open','revised','contested','to-owner','answered')),
        resolution_json TEXT, resolved_revision INTEGER
      );
      CREATE INDEX IF NOT EXISTS planning_findings_planning ON planning_findings(planning_id);
      CREATE TABLE IF NOT EXISTS planning_questions (
        id TEXT PRIMARY KEY, planning_id TEXT NOT NULL, review_id TEXT NOT NULL, source TEXT NOT NULL,
        agent_question_id TEXT, revision INTEGER NOT NULL, finding_id TEXT, weight TEXT,
        body TEXT NOT NULL,
        route TEXT NOT NULL DEFAULT 'open'
          CHECK(route IN ('open','conversation','architect','owner','merged','owner-answered')),
        merged_into TEXT, answer TEXT, citation_json TEXT, answered_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS planning_questions_planning ON planning_questions(planning_id);
      CREATE TABLE IF NOT EXISTS planning_tasked (
        planning_id TEXT NOT NULL, draft_id TEXT NOT NULL, revision INTEGER NOT NULL,
        task_id TEXT, reference TEXT, plan_id TEXT, self_review_id TEXT, changed_fields_json TEXT,
        PRIMARY KEY(planning_id, draft_id)
      );
    `)
    // Generation 1 had no `architect_json`; the Architect's own classification is recorded beside D1's.
    const columns = db
      .query<{ name: string }, []>("PRAGMA table_info(planning_decisions)")
      .all()
      .map((column) => column.name)
    if (!columns.includes("architect_json"))
      db.exec("ALTER TABLE planning_decisions ADD COLUMN architect_json TEXT")
    // Generation 3: the observations the decision model answered, with the piece of each maximum.
    if (!columns.includes("observations_json"))
      db.exec("ALTER TABLE planning_decisions ADD COLUMN observations_json TEXT")
    // Generation 5: technical answers need no invented user quotation.
    const questionsDDL = db
      .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='planning_questions'")
      .get()!.sql
    if (!questionsDDL.includes("'architect'"))
      db.exec(`
        ALTER TABLE planning_questions RENAME TO planning_questions_previous;
        CREATE TABLE planning_questions (
          id TEXT PRIMARY KEY, planning_id TEXT NOT NULL, review_id TEXT NOT NULL, source TEXT NOT NULL,
          agent_question_id TEXT, revision INTEGER NOT NULL, finding_id TEXT, weight TEXT,
          body TEXT NOT NULL, route TEXT NOT NULL DEFAULT 'open'
            CHECK(route IN ('open','conversation','architect','owner','merged','owner-answered')),
          merged_into TEXT, answer TEXT, citation_json TEXT, answered_at INTEGER
        );
        INSERT INTO planning_questions SELECT * FROM planning_questions_previous ORDER BY rowid;
        DROP TABLE planning_questions_previous;
        CREATE INDEX planning_questions_planning ON planning_questions(planning_id);
      `)
  })
}

const snake = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)
const camel = (key: string) => key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())

/** `null` and `undefined` are the same absent value; SQLite columns are nullable except keys. */
type Fields = Record<string, string | number | null | undefined>

function insert(db: Database, table: string, row: object, conflict = ""): number {
  const entries = Object.entries(row as Fields).filter(([, value]) => value !== undefined)
  const columns = entries.map(([key]) => snake(key))
  return db
    .query(
      `INSERT ${conflict} INTO ${table}(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`,
    )
    .run(...entries.map(([, value]) => value as string | number | null)).changes
}

function update(
  db: Database,
  table: string,
  set: Fields,
  where: string,
  args: (string | number)[],
) {
  const entries = Object.entries(set).filter(([, value]) => value !== undefined)
  if (!entries.length) return 0
  return db
    .query(
      `UPDATE ${table} SET ${entries.map(([key]) => `${snake(key)}=?`).join(",")} WHERE ${where}`,
    )
    .run(...entries.map(([, value]) => value as string | number | null), ...args).changes
}

function camelRow<T>(row: Record<string, unknown> | null | undefined): T | undefined {
  if (!row) return undefined
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [camel(key), value])) as T
}

const select = <T>(db: Database, sql: string, args: (string | number)[]): T[] =>
  db
    .query<Record<string, unknown>, (string | number)[]>(sql)
    .all(...args)
    .map((row) => camelRow<T>(row)!)

export type DecisionStatus = "decided" | "none" | "unavailable"
export interface DecisionRow {
  id: string
  projectKey: string
  sessionId: string
  messageId: string
  createdAt: number
  askText: string
  askChars: number
  strategy?: string | null
  decider?: string | null
  deciderModel?: string | null
  status: DecisionStatus
  reason?: string | null
  size?: string | null
  scoresJson?: string | null
  selectedJson?: string | null
  threshold?: number | null
  constantsJson?: string | null
  modelMs?: number | null
  elapsedMs?: number | null
  calls?: number | null
  openPlanningIdsJson?: string | null
  deliveredText?: string | null
  lateJson?: string | null
  /** The Architect's own pick, `{source:"architect", size, agents}`, for comparison with D1 on the same ask. */
  architectJson?: string | null
  /** `{observation: {score, nodeID}}`: the largest P(yes) of each observation over the pieces. */
  observationsJson?: string | null
}
export interface DecisionNodeRow {
  decisionId: string
  nodeId: string
  parentId?: string | null
  depth: number
  spanStart?: number | null
  spanEnd?: number | null
  kind?: string | null
  /** `[{questions:string[], probabilities:Record<q,Record<choice,number>>, elapsedMs, inputTokens}]` */
  callsJson?: string | null
  outcome?: string | null
  inputTokens?: number | null
  elapsedMs?: number | null
}
export interface PlanningRow {
  id: string
  projectKey: string
  projectDirectory: string
  sessionId: string
  decisionId?: string | null
  title: string
  state: PlanningState
  revision: number
  createdAt: number
  updatedAt: number
  taskedPlanId?: string | null
}
export interface RevisionRow {
  planningId: string
  revision: number
  body: string
  validation: string
  fieldHashes: string
  authorSession?: string | null
  createdAt: number
}
export type ReviewStage = "review" | "final"
export interface ReviewRow {
  id: string
  planningId: string
  revision: number
  stage: ReviewStage
  selectionJson: string
  createdAt: number
  settledAt?: number | null
  returnedAt?: number | null
  notifiedAt?: number | null
}
export interface RunRow {
  id: string
  reviewId: string
  agent: string
  attempt: number
  sessionId?: string | null
  state: PlanningRunState
  promptMessageId?: string | null
  startedAt: number
  lastActivityAt?: number | null
  maxGapMs?: number | null
  endedAt?: number | null
  reason?: string | null
  rawReply?: string | null
  inputTokens?: number | null
  outputTokens?: number | null
  cacheReadTokens?: number | null
  modelJson?: string | null
  mapHash?: string | null
  mapTokens?: number | null
  durationMs?: number | null
}
export type FindingResolution = "open" | "revised" | "contested" | "to-owner" | "answered"
export interface FindingRow {
  id: string
  planningId: string
  reviewId: string
  runId: string
  source: string
  agentFindingId?: string | null
  revision: number
  draftId?: string | null
  unit?: string | null
  field?: string | null
  severity?: string | null
  confidence?: string | null
  body: string
  resolution?: FindingResolution
  resolutionJson?: string | null
  resolvedRevision?: number | null
}
export type QuestionRoute =
  "open" | "conversation" | "architect" | "owner" | "merged" | "owner-answered"
export interface QuestionRow {
  id: string
  planningId: string
  reviewId: string
  source: string
  agentQuestionId?: string | null
  revision: number
  findingId?: string | null
  weight?: string | null
  body: string
  route?: QuestionRoute
  mergedInto?: string | null
  answer?: string | null
  citationJson?: string | null
  answeredAt?: number | null
}
export interface TaskedRow {
  planningId: string
  draftId: string
  revision: number
  taskId?: string | null
  reference?: string | null
  planId?: string | null
  selfReviewId?: string | null
  changedFieldsJson?: string | null
}

export type TaskingFinalization = "committed" | "replayed"

/** Rows stay as stored (JSON columns are strings); typed readers belong to the callers' modules. */
export class PlanningStore {
  constructor(private readonly repository: Storage) {}

  /**
   * Idempotent on `(session_id, message_id)`: prompt hooks are retry-safe, not exactly-once, so
   * the first row wins and its nodes are kept. Returns whether this call wrote.
   */
  recordDecision(row: DecisionRow, nodes: readonly DecisionNodeRow[] = []): boolean {
    return this.repository.atomic((db) => {
      if (insert(db, "planning_decisions", row, "OR IGNORE") === 0) return false
      for (const node of nodes) insert(db, "planning_decision_nodes", node)
      return true
    })
  }

  /** Late results (a decider answering after the delivery wait) merge into `late_json`. */
  updateDecision(id: string, patch: Partial<Omit<DecisionRow, "id">>): void {
    this.repository.atomic((db) => update(db, "planning_decisions", patch as Fields, "id=?", [id]))
  }

  decision(sessionID: string, messageID: string): DecisionRow | undefined {
    return this.repository.read((db) =>
      camelRow<DecisionRow>(
        db
          .query<Record<string, unknown>, [string, string]>(
            "SELECT * FROM planning_decisions WHERE session_id=? AND message_id=?",
          )
          .get(sessionID, messageID),
      ),
    )
  }

  /** The Architect's own classification of the ask, recorded beside the decision model's. */
  setArchitectPick(decisionID: string, pick: { size?: string; agents?: readonly string[] }): void {
    this.repository.atomic((db) =>
      update(
        db,
        "planning_decisions",
        { architectJson: JSON.stringify({ source: "architect", ...pick }) },
        "id=?",
        [decisionID],
      ),
    )
  }

  /** Pieces of a decision recorded after its row (a late result). */
  addDecisionNodes(nodes: readonly DecisionNodeRow[]): void {
    this.repository.atomic((db) => {
      for (const node of nodes) insert(db, "planning_decision_nodes", node, "OR IGNORE")
    })
  }

  /** The session's decisions, oldest first. */
  sessionDecisions(sessionID: string): DecisionRow[] {
    return this.repository.read((db) =>
      select<DecisionRow>(
        db,
        "SELECT * FROM planning_decisions WHERE session_id=? ORDER BY created_at, id",
        [sessionID],
      ),
    )
  }

  decisionByID(id: string): DecisionRow | undefined {
    return this.repository.read((db) =>
      camelRow<DecisionRow>(
        db
          .query<Record<string, unknown>, [string]>("SELECT * FROM planning_decisions WHERE id=?")
          .get(id),
      ),
    )
  }

  decisionNodes(decisionID: string): DecisionNodeRow[] {
    return this.repository.read((db) =>
      select<DecisionNodeRow>(
        db,
        "SELECT * FROM planning_decision_nodes WHERE decision_id=? ORDER BY depth, node_id",
        [decisionID],
      ),
    )
  }

  /** A new plan starts at revision 0 in `drafted`; its first revision is `appendRevision`. */
  createPlanning(row: Omit<PlanningRow, "state" | "revision"> & Partial<PlanningRow>): void {
    this.repository.atomic((db) => {
      insert(db, "planning_plannings", { state: "drafted", revision: 0, ...row })
    })
  }

  planning(id: string): PlanningRow | undefined {
    return this.repository.read((db) =>
      camelRow<PlanningRow>(
        db
          .query<Record<string, unknown>, [string]>("SELECT * FROM planning_plannings WHERE id=?")
          .get(id),
      ),
    )
  }

  /** Plans of a session, newest first; `open` leaves out tasked and abandoned ones. */
  plannings(sessionID: string, open = false): PlanningRow[] {
    return this.repository.read((db) =>
      select<PlanningRow>(
        db,
        `SELECT * FROM planning_plannings WHERE session_id=?${
          open ? " AND state NOT IN ('tasked','abandoned')" : ""
        } ORDER BY created_at DESC, id`,
        [sessionID],
      ),
    )
  }

  /** A bounded, project-scoped native page in the same order as `plannings`. */
  planningPage(
    projectKey: string,
    sessionID: string,
    after: string | undefined,
    limit: number,
  ): { items: PlanningRow[]; next: string | null } {
    return this.repository.read((db) => {
      // An invalid or foreign cursor deliberately restarts at the first page. This preserves the
      // old list behavior while ensuring a cursor cannot escape the caller's project/session.
      const cursor = after
        ? db
            .query<{ createdAt: number; id: string }, [string, string, string]>(
              `SELECT created_at AS createdAt, id FROM planning_plannings
                 WHERE id=? AND project_key=? AND session_id=? AND revision>0`,
            )
            .get(after, projectKey, sessionID)
        : undefined
      const rows = cursor
        ? select<PlanningRow>(
            db,
            `SELECT id, project_key, project_directory, session_id, decision_id, title, state, revision, created_at, updated_at, tasked_plan_id FROM planning_plannings
               WHERE project_key=? AND session_id=? AND revision>0
                 AND (created_at<? OR (created_at=? AND id>?))
               ORDER BY created_at DESC, id LIMIT ?`,
            [projectKey, sessionID, cursor.createdAt, cursor.createdAt, cursor.id, limit + 1],
          )
        : select<PlanningRow>(
            db,
            `SELECT id, project_key, project_directory, session_id, decision_id, title, state, revision, created_at, updated_at, tasked_plan_id FROM planning_plannings
               WHERE project_key=? AND session_id=? AND revision>0
               ORDER BY created_at DESC, id LIMIT ?`,
            [projectKey, sessionID, limit + 1],
          )
      const items = rows.slice(0, limit)
      return { items, next: rows.length > limit ? (items.at(-1)?.id ?? null) : null }
    })
  }

  /**
   * Append-only. `expectedRevision` is the revision the author edited from: when another revision
   * landed since, nothing is written and the current revision comes back as `conflict`.
   * `undefined` appends to whatever is current.
   */
  appendRevision(
    planningID: string,
    expectedRevision: number | undefined,
    body: unknown,
    validation: unknown,
    hashes: unknown,
    authorSession?: string,
    now = Date.now(),
  ): { revision: number } | { conflict: number } {
    return this.repository.atomic((db) => {
      const row = db
        .query<{ revision: number }, [string]>("SELECT revision FROM planning_plannings WHERE id=?")
        .get(planningID)
      if (!row) throw new Error(`Unknown planning ${planningID}`)
      if (expectedRevision !== undefined && expectedRevision !== row.revision)
        return { conflict: row.revision }
      const revision = row.revision + 1
      insert(db, "planning_revisions", {
        planningId: planningID,
        revision,
        body: JSON.stringify(body),
        validation: JSON.stringify(validation),
        fieldHashes: JSON.stringify(hashes),
        authorSession,
        createdAt: now,
      })
      update(db, "planning_plannings", { revision, updatedAt: now }, "id=?", [planningID])
      return { revision }
    })
  }

  revision(planningID: string, revision: number): RevisionRow | undefined {
    return this.repository.read((db) =>
      camelRow<RevisionRow>(
        db
          .query<Record<string, unknown>, [string, number]>(
            "SELECT * FROM planning_revisions WHERE planning_id=? AND revision=?",
          )
          .get(planningID, revision),
      ),
    )
  }

  revisions(planningID: string): RevisionRow[] {
    return this.repository.read((db) =>
      select<RevisionRow>(
        db,
        "SELECT * FROM planning_revisions WHERE planning_id=? ORDER BY revision",
        [planningID],
      ),
    )
  }

  /** The XState function inside SQL refuses an invalid transition; the row stays unchanged. */
  move(planningID: string, to: PlanningState, now = Date.now()): PlanningState {
    return this.repository.atomic((db) => {
      registerLifecycleTransitions(db)
      const row = db
        .query<{ state: string }, [string, number, string]>(
          "UPDATE planning_plannings SET state=lz_runner_transition('planning',state,?),updated_at=? WHERE id=? RETURNING state",
        )
        .get(to, now, planningID)
      if (!row) throw new Error(`Unknown planning ${planningID}`)
      return row.state as PlanningState
    })
  }

  setTitle(planningID: string, title: string): void {
    this.repository.atomic((db) =>
      update(db, "planning_plannings", { title }, "id=?", [planningID]),
    )
  }

  setTaskedPlan(planningID: string, planID: string): void {
    this.repository.atomic((db) =>
      update(db, "planning_plannings", { taskedPlanId: planID }, "id=?", [planningID]),
    )
  }

  createReview(row: ReviewRow): void {
    this.repository.atomic((db) => insert(db, "planning_reviews", row))
  }

  review(id: string): ReviewRow | undefined {
    return this.repository.read((db) =>
      camelRow<ReviewRow>(
        db
          .query<Record<string, unknown>, [string]>("SELECT * FROM planning_reviews WHERE id=?")
          .get(id),
      ),
    )
  }

  reviews(planningID: string): ReviewRow[] {
    return this.repository.read((db) =>
      select<ReviewRow>(
        db,
        "SELECT * FROM planning_reviews WHERE planning_id=? ORDER BY created_at, id",
        [planningID],
      ),
    )
  }

  /** Reviews whose runs may still be open, for the scheduler participant. */
  unsettledReviews(): ReviewRow[] {
    return this.repository.read((db) =>
      select<ReviewRow>(
        db,
        "SELECT * FROM planning_reviews WHERE settled_at IS NULL ORDER BY created_at, id",
        [],
      ),
    )
  }

  /** The open review of this plan, stage and revision, if any. */
  openReview(planningID: string, stage: ReviewStage, revision: number): ReviewRow | undefined {
    return this.reviews(planningID).find(
      (review) => review.stage === stage && review.revision === revision && !review.settledAt,
    )
  }

  /**
   * Whether any review is open or awaits its notice: the one read an idle tick makes. Both
   * predicates are partial indexes, so it costs the same however many reviews are settled.
   */
  hasOpenReviewWork(): boolean {
    return this.repository.read(
      (db) =>
        db
          .query(
            `SELECT 1 AS open FROM planning_reviews WHERE settled_at IS NULL
             UNION ALL
             SELECT 1 FROM planning_reviews
             WHERE settled_at IS NOT NULL AND returned_at IS NULL AND notified_at IS NULL LIMIT 1`,
          )
          .get() !== null,
    )
  }

  /** Settled reviews no live caller returned and no notice reported yet. */
  reviewsToNotify(): ReviewRow[] {
    return this.repository.read((db) =>
      select<ReviewRow>(
        db,
        "SELECT * FROM planning_reviews WHERE settled_at IS NOT NULL AND returned_at IS NULL AND notified_at IS NULL ORDER BY settled_at, id",
        [],
      ),
    )
  }

  /** Claims the one notice; a second claimant, in this process or another, gets `false`. */
  claimNotice(reviewID: string, now: number): boolean {
    return this.repository.atomic(
      (db) =>
        db
          .query("UPDATE planning_reviews SET notified_at=? WHERE id=? AND notified_at IS NULL")
          .run(now, reviewID).changes === 1,
    )
  }

  /**
   * Settles a review once: sets `settled_at` only if unset, and then, in the same transaction,
   * stores the findings and questions and moves the plan out of `in-review`. A second caller
   * changes nothing and gets `false`.
   */
  settleReview(input: {
    reviewID: string
    planningID: string
    now: number
    findings: FindingRow[]
    questions: QuestionRow[]
    /** Where a plan in state `from` goes; a plan in any other state is left as it is. */
    from?: PlanningState
    to?: PlanningState
  }): boolean {
    return this.repository.atomic((db) => {
      registerLifecycleTransitions(db)
      const changed = db
        .query("UPDATE planning_reviews SET settled_at=? WHERE id=? AND settled_at IS NULL")
        .run(input.now, input.reviewID).changes
      if (changed !== 1) return false
      for (const finding of input.findings) insert(db, "planning_findings", finding, "OR IGNORE")
      for (const question of input.questions)
        insert(db, "planning_questions", question, "OR IGNORE")
      if (input.from && input.to)
        db.query(
          "UPDATE planning_plannings SET state=lz_runner_transition('planning',state,?),updated_at=? WHERE id=? AND state=?",
        ).run(input.to, input.now, input.planningID, input.from)
      return true
    })
  }

  updateReview(
    id: string,
    patch: Partial<Pick<ReviewRow, "settledAt" | "returnedAt" | "notifiedAt">>,
  ) {
    return this.repository.atomic((db) =>
      update(db, "planning_reviews", patch as Fields, "id=?", [id]),
    )
  }

  createRun(row: RunRow, completion?: { failureLimit: number }): void {
    this.repository.atomic((db) => {
      registerLifecycleTransitions(db)
      insert(db, "planning_runs", row)
      if (completion && row.sessionId && row.promptMessageId)
        openRoleCompletion(db, {
          operationID: row.id,
          sessionID: row.sessionId,
          inputID: row.promptMessageId,
          role: row.agent as CompletionJevRole,
          failureLimit: completion.failureLimit,
        })
    })
  }

  roleCompletion(operationID: string) {
    return this.repository.read((db) => readRoleCompletion(db, operationID))
  }

  rebindRoleCompletion(operationID: string, oldInputID: string, newInputID: string) {
    return this.repository.atomic((db) =>
      rebindRoleCompletion(db, operationID, oldInputID, newInputID),
    )
  }

  /** Rebind the role row and its planning run together before admitting a reminder input. */
  rebindPlanningInput(
    operationID: string,
    sessionID: string,
    oldInputID: string,
    newInputID: string,
  ) {
    return this.repository.atomic((db) => {
      if (!rebindRoleCompletion(db, operationID, oldInputID, newInputID))
        throw new Error("Planning completion binding could not be rebound")
      const changed = db
        .query(
          `UPDATE planning_runs SET prompt_message_id=?
           WHERE id=? AND session_id=? AND state='running' AND prompt_message_id=?`,
        )
        .run(newInputID, operationID, sessionID, oldInputID).changes
      if (changed !== 1) throw new Error("Planning run input changed before completion rebind")
      return true
    })
  }

  run(id: string): RunRow | undefined {
    return this.repository.read((db) =>
      camelRow<RunRow>(
        db
          .query<Record<string, unknown>, [string]>("SELECT * FROM planning_runs WHERE id=?")
          .get(id),
      ),
    )
  }

  runs(reviewID: string): RunRow[] {
    return this.repository.read((db) =>
      select<RunRow>(
        db,
        "SELECT * FROM planning_runs WHERE review_id=? ORDER BY started_at, attempt, id",
        [reviewID],
      ),
    )
  }

  /** The one unsettled review owned by an active native child, if it is unambiguous. */
  reviewForActiveSession(sessionID: string): string | undefined {
    return this.repository.read((db) => {
      const rows = db
        .query<{ review_id: string }, [string]>(
          `SELECT r.id AS review_id
           FROM planning_runs p JOIN planning_reviews r ON r.id=p.review_id
           WHERE p.session_id=? AND p.state IN ('starting','running') AND r.settled_at IS NULL
           LIMIT 2`,
        )
        .all(sessionID)
      return rows.length === 1 ? rows[0]!.review_id : undefined
    })
  }

  /** Progress facts that do not change state (activity time, session id, token counts). */
  patchRun(
    id: string,
    patch: Partial<Omit<RunRow, "id" | "state">>,
    state?: PlanningRunState,
  ): number {
    return this.repository.atomic((db) =>
      update(
        db,
        "planning_runs",
        patch as Fields,
        state ? "id=? AND state=?" : "id=?",
        state ? [id, state] : [id],
      ),
    )
  }

  /** Compare-and-set on `from`: a stale caller changes 0 rows. */
  moveRun(
    runID: string,
    from: PlanningRunState,
    to: PlanningRunState,
    patch: Partial<Omit<RunRow, "id" | "state">> = {},
  ): number {
    return this.repository.atomic((db) => {
      registerLifecycleTransitions(db)
      const entries = Object.entries(patch as Fields).filter(([, value]) => value !== undefined)
      return db
        .query(
          `UPDATE planning_runs SET state=lz_runner_transition('planningRun',state,?)${entries
            .map(([key]) => `,${snake(key)}=?`)
            .join("")} WHERE id=? AND state=?`,
        )
        .run(to, ...entries.map(([, value]) => value as string | number | null), runID, from)
        .changes
    })
  }

  addFinding(row: FindingRow): void {
    this.repository.atomic((db) => insert(db, "planning_findings", row))
  }

  findings(planningID: string): FindingRow[] {
    return this.repository.read((db) =>
      select<FindingRow>(db, "SELECT * FROM planning_findings WHERE planning_id=? ORDER BY rowid", [
        planningID,
      ]),
    )
  }

  updateFinding(
    id: string,
    patch: Partial<Pick<FindingRow, "resolution" | "resolutionJson" | "resolvedRevision">>,
  ) {
    return this.repository.atomic((db) =>
      update(db, "planning_findings", patch as Fields, "id=?", [id]),
    )
  }

  addQuestion(row: QuestionRow): void {
    this.repository.atomic((db) => insert(db, "planning_questions", row))
  }

  questions(planningID: string): QuestionRow[] {
    return this.repository.read((db) =>
      select<QuestionRow>(
        db,
        "SELECT * FROM planning_questions WHERE planning_id=? ORDER BY rowid",
        [planningID],
      ),
    )
  }

  updateQuestion(
    id: string,
    patch: Partial<
      Pick<QuestionRow, "route" | "mergedInto" | "answer" | "citationJson" | "answeredAt">
    >,
  ) {
    return this.repository.atomic((db) =>
      update(db, "planning_questions", patch as Fields, "id=?", [id]),
    )
  }

  recordTasked(row: TaskedRow): void {
    this.repository.atomic((db) => insert(db, "planning_tasked", row, "OR REPLACE"))
  }

  /** Same finalization for a caller already inside the runner's submission transaction. */
  finalizeTaskingIn(
    db: Database,
    input: {
      planningID: string
      revision: number
      planID: string
      tasks: readonly TaskedRow[]
      now: number
    },
  ): TaskingFinalization {
    registerLifecycleTransitions(db)
    const planning = db
      .query<{ state: PlanningState; revision: number; tasked_plan_id: string | null }, [string]>(
        "SELECT state,revision,tasked_plan_id FROM planning_plannings WHERE id=?",
      )
      .get(input.planningID)
    if (!planning) throw new Error(`Unknown planning ${input.planningID}`)

    const existing = select<TaskedRow>(
      db,
      "SELECT planning_id,draft_id,revision,task_id,reference,plan_id,self_review_id,changed_fields_json FROM planning_tasked WHERE planning_id=? ORDER BY rowid",
      [input.planningID],
    )
    const incoming = new Map(input.tasks.map((task) => [task.draftId, task]))
    if (incoming.size !== input.tasks.length)
      throw new Error("Planning tasking contains duplicate draft mappings")
    for (const row of existing) {
      const task = incoming.get(row.draftId)
      const matches =
        task !== undefined &&
        row.revision === task.revision &&
        (row.taskId ?? null) === (task.taskId ?? null) &&
        (row.reference ?? null) === (task.reference ?? null) &&
        (row.planId ?? null) === (task.planId ?? null) &&
        (row.selfReviewId ?? null) === (task.selfReviewId ?? null) &&
        (row.changedFieldsJson ?? null) === (task.changedFieldsJson ?? null)
      if (!matches) throw new Error("Planning task mappings conflict with the submitted receipt")
    }
    if (planning.state === "tasked") {
      if (planning.revision !== input.revision || planning.tasked_plan_id !== input.planID)
        throw new Error("Planning tasking already committed for a different receipt")
      for (const task of input.tasks) {
        if (!existing.some((row) => row.draftId === task.draftId))
          insert(db, "planning_tasked", task)
      }
      return "replayed"
    }
    if (planning.state === "abandoned") throw new Error("Plan was abandoned while tasking")
    if (planning.revision !== input.revision)
      throw new Error("Plan revision changed while tasking; retry from the current revision")

    for (const task of input.tasks) {
      if (!existing.some((row) => row.draftId === task.draftId)) insert(db, "planning_tasked", task)
    }
    const changed = db
      .query(
        "UPDATE planning_plannings SET tasked_plan_id=?, state=lz_runner_transition('planning',state,?), updated_at=? WHERE id=? AND revision=? AND state=?",
      )
      .run(
        input.planID,
        "tasked",
        input.now,
        input.planningID,
        input.revision,
        planning.state,
      ).changes
    if (changed !== 1) throw new Error("Plan changed while tasking; retry from current state")
    return "committed"
  }

  tasked(planningID: string): TaskedRow[] {
    return this.repository.read((db) =>
      select<TaskedRow>(
        db,
        "SELECT planning_id,draft_id,revision,task_id,reference,plan_id,self_review_id,changed_fields_json FROM planning_tasked WHERE planning_id=? ORDER BY rowid",
        [planningID],
      ),
    )
  }
}
