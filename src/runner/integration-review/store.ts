import type { Database } from "bun:sqlite"
import { fingerprint } from "../../identity.ts"
import type { TaskRepository } from "../../storage.ts"
import { IntegrationReviewRecordSchema, type IntegrationReviewRecord } from "./contract.ts"

export const INTEGRATION_REVIEW_MODULE = {
  name: "integration-review",
  generation: 1,
  tables: ["runner_integration_reviews", "runner_integration_review_history"],
} as const

export function installIntegrationReviewSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runner_integration_reviews (
      id TEXT PRIMARY KEY,
      project_directory TEXT NOT NULL,
      identity_key TEXT NOT NULL UNIQUE,
      plan_id TEXT NOT NULL REFERENCES runner_plans(id),
      scope TEXT NOT NULL CHECK(scope IN ('task','plan')),
      task_id TEXT,
      task_ids_json TEXT NOT NULL,
      artifact TEXT NOT NULL,
      target_id TEXT,
      target_branch TEXT NOT NULL,
      target_baseline_head TEXT NOT NULL,
      candidate_head TEXT NOT NULL,
      reviewed_head TEXT NOT NULL,
      final_commit TEXT,
      accepted_target_head TEXT,
      workspace TEXT,
      checks_json TEXT NOT NULL,
      participants_json TEXT NOT NULL,
      state TEXT NOT NULL,
      report_json TEXT,
      session_id TEXT,
      prompt_id TEXT,
      prompt_state TEXT NOT NULL DEFAULT 'none',
      model_json TEXT,
      round INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      reconciliation_reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      version INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS runner_integration_reviews_plan
      ON runner_integration_reviews(project_directory,plan_id,created_at DESC,id);
    CREATE INDEX IF NOT EXISTS runner_integration_reviews_target
      ON runner_integration_reviews(project_directory,target_id,target_branch,state);
    CREATE TABLE IF NOT EXISTS runner_integration_review_history (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      review_id TEXT NOT NULL REFERENCES runner_integration_reviews(id),
      request_id TEXT,
      event TEXT NOT NULL,
      actor TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS runner_integration_review_history_review
      ON runner_integration_review_history(review_id,sequence);
    CREATE INDEX IF NOT EXISTS runner_integration_review_history_request
      ON runner_integration_review_history(review_id,request_id);
  `)
}

type ReviewRow = {
  id: string
  project_directory: string
  plan_id: string
  scope: string
  task_id: string | null
  task_ids_json: string
  artifact: string
  target_id: string | null
  target_branch: string
  target_baseline_head: string
  candidate_head: string
  reviewed_head: string
  final_commit: string | null
  accepted_target_head: string | null
  workspace: string | null
  checks_json: string
  participants_json: string
  state: string
  report_json: string | null
  session_id: string | null
  prompt_id: string | null
  prompt_state: string
  model_json: string | null
  round: number
  reason: string | null
  reconciliation_reason: string | null
  created_at: number
  updated_at: number
  version: number
}

function decode(row: ReviewRow): IntegrationReviewRecord {
  return IntegrationReviewRecordSchema.parse({
    id: row.id,
    projectDirectory: row.project_directory,
    planID: row.plan_id,
    scope: row.scope,
    taskID: row.task_id,
    taskIDs: JSON.parse(row.task_ids_json),
    artifact: row.artifact,
    targetID: row.target_id,
    targetBranch: row.target_branch,
    targetBaselineHead: row.target_baseline_head,
    candidateHead: row.candidate_head,
    reviewedHead: row.reviewed_head,
    finalCommit: row.final_commit,
    acceptedTargetHead: row.accepted_target_head,
    workspace: row.workspace,
    checks: JSON.parse(row.checks_json),
    participants: JSON.parse(row.participants_json),
    state: row.state,
    report: row.report_json ? JSON.parse(row.report_json) : null,
    sessionID: row.session_id,
    promptID: row.prompt_id,
    promptState: row.prompt_state,
    model: row.model_json ? JSON.parse(row.model_json) : null,
    round: row.round,
    reason: row.reason,
    reconciliationReason: row.reconciliation_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  })
}

function selectReview(db: Database, projectDirectory: string, reviewID: string) {
  return db
    .query<ReviewRow, [string, string]>(
      `SELECT id,project_directory,plan_id,scope,task_id,task_ids_json,artifact,target_id,
              target_branch,target_baseline_head,candidate_head,reviewed_head,final_commit,
              accepted_target_head,workspace,checks_json,participants_json,state,report_json,
              session_id,prompt_id,prompt_state,model_json,round,reason,reconciliation_reason,
              created_at,updated_at,version
       FROM runner_integration_reviews WHERE project_directory=? AND id=? LIMIT 1`,
    )
    .get(projectDirectory, reviewID)
}

export function integrationReviewIn(
  db: Database,
  projectDirectory: string,
  reviewID: string,
): IntegrationReviewRecord | undefined {
  const row = selectReview(db, projectDirectory, reviewID)
  return row ? decode(row) : undefined
}

function integrationReviewHistoryIn(
  db: Database,
  reviewID: string,
  afterSequence = 0,
  limit = 100,
) {
  const pageSize = Math.max(1, Math.min(200, limit))
  const rows = db
    .query<
      {
        sequence: number
        request_id: string | null
        event: string
        actor: string
        payload_json: string
        created_at: number
      },
      [string, number, number]
    >(
      `SELECT sequence,request_id,event,actor,payload_json,created_at
       FROM runner_integration_review_history
       WHERE review_id=? AND sequence>? ORDER BY sequence LIMIT ?`,
    )
    .all(reviewID, afterSequence, pageSize + 1)
  const hasMore = rows.length > pageSize
  const page = hasMore ? rows.slice(0, pageSize) : rows
  return {
    items: page.map((row) => ({
      sequence: row.sequence,
      reviewID,
      requestID: row.request_id,
      event: row.event,
      actor: row.actor,
      payload: JSON.parse(row.payload_json) as unknown,
      createdAt: row.created_at,
    })),
    nextCursor: hasMore ? page.at(-1)!.sequence : null,
  }
}

export function integrationReviewsForTaskIn(
  db: Database,
  projectDirectory: string,
  taskID: string,
  planID?: string,
  limit = 100,
) {
  const pageSize = Math.max(1, Math.min(100, limit))
  const rows = db
    .query<ReviewRow, [string, string | null, string | null, string, number]>(
      `SELECT review.id,review.project_directory,review.plan_id,review.scope,review.task_id,
              review.task_ids_json,review.artifact,review.target_id,review.target_branch,
              review.target_baseline_head,review.candidate_head,review.reviewed_head,
              review.final_commit,review.accepted_target_head,review.workspace,review.checks_json,
              review.participants_json,review.state,review.report_json,review.session_id,
              review.prompt_id,review.prompt_state,review.model_json,review.round,review.reason,
              review.reconciliation_reason,review.created_at,review.updated_at,review.version
       FROM runner_integration_reviews review
       WHERE review.project_directory=?
         AND (? IS NULL OR review.plan_id=?)
         AND EXISTS (
           SELECT 1 FROM json_each(review.task_ids_json) participant
           WHERE participant.value=?
         )
       ORDER BY review.updated_at DESC,review.id DESC LIMIT ?`,
    )
    .all(projectDirectory, planID ?? null, planID ?? null, taskID, pageSize)
  return rows.map(decode)
}

function appendHistory(
  db: Database,
  input: {
    reviewID: string
    requestID?: string
    event: string
    actor: string
    payload: unknown
    now: number
  },
) {
  db.query(
    `INSERT INTO runner_integration_review_history(
       review_id,request_id,event,actor,payload_json,created_at
     ) VALUES(?,?,?,?,?,?)`,
  ).run(
    input.reviewID,
    input.requestID ?? null,
    input.event,
    input.actor,
    JSON.stringify(input.payload),
    input.now,
  )
}

function requestSeen(db: Database, reviewID: string, requestID: string) {
  return Boolean(
    db
      .query(
        `SELECT 1 FROM runner_integration_review_history
         WHERE review_id=? AND request_id=? LIMIT 1`,
      )
      .get(reviewID, requestID),
  )
}

export type StageReview = {
  id: string
  projectDirectory: string
  requestID: string
  planID: string
  scope: IntegrationReviewRecord["scope"]
  taskID: string | null
  taskIDs: string[]
  artifact: string
  targetID: string | null
  targetBranch: string
  targetBaselineHead: string
  candidateHead: string
  checks: IntegrationReviewRecord["checks"]
  participants: IntegrationReviewRecord["participants"]
  reason: string
}

export class IntegrationReviewStore {
  constructor(private readonly repository: TaskRepository) {}

  get(reviewID: string) {
    return this.repository.read((db) =>
      integrationReviewIn(db, this.repository.projectDirectory, reviewID),
    )
  }

  forPlan(planID: string, after?: { createdAt: number; id: string }, limit = 20) {
    return this.repository.read((db) => {
      const pageSize = Math.max(1, Math.min(100, limit))
      const rows = db
        .query<ReviewRow, [string, string, number | null, number, number, string, number]>(
          `SELECT id,project_directory,plan_id,scope,task_id,task_ids_json,artifact,target_id,
                  target_branch,target_baseline_head,candidate_head,reviewed_head,final_commit,
                  accepted_target_head,workspace,checks_json,participants_json,state,report_json,
                  session_id,prompt_id,prompt_state,model_json,round,reason,reconciliation_reason,
                  created_at,updated_at,version
           FROM runner_integration_reviews
           WHERE project_directory=? AND plan_id=?
             AND (? IS NULL OR created_at>? OR (created_at=? AND id>?))
           ORDER BY created_at,id LIMIT ?`,
        )
        .all(
          this.repository.projectDirectory,
          planID,
          after?.createdAt ?? null,
          after?.createdAt ?? 0,
          after?.createdAt ?? 0,
          after?.id ?? "",
          pageSize + 1,
        )
      const hasMore = rows.length > pageSize
      const page = hasMore ? rows.slice(0, pageSize) : rows
      return {
        items: page.map(decode),
        nextCursor: hasMore ? { createdAt: page.at(-1)!.created_at, id: page.at(-1)!.id } : null,
      }
    })
  }

  forTask(taskID: string, limit = 20) {
    return this.repository.read((db) =>
      integrationReviewsForTaskIn(db, this.repository.projectDirectory, taskID, undefined, limit),
    )
  }

  history(reviewID: string, afterSequence = 0, limit = 100) {
    return this.repository.read((db) =>
      integrationReviewHistoryIn(db, reviewID, afterSequence, limit),
    )
  }

  hasRequest(reviewID: string, requestID: string) {
    return this.repository.read((db) =>
      Boolean(
        db
          .query(
            `SELECT 1 FROM runner_integration_review_history
             WHERE review_id=? AND request_id=? LIMIT 1`,
          )
          .get(reviewID, requestID),
      ),
    )
  }

  stage(input: StageReview, actor: string, now: number): IntegrationReviewRecord {
    const identityKey = fingerprint({
      projectDirectory: input.projectDirectory,
      planID: input.planID,
      scope: input.scope,
      taskID: input.taskID,
      taskIDs: input.taskIDs,
      artifact: input.artifact,
      targetID: input.targetID,
      targetBranch: input.targetBranch,
      targetBaselineHead: input.targetBaselineHead,
      candidateHead: input.candidateHead,
      participants: input.participants.map(({ taskID, attemptID, artifact }) => ({
        taskID,
        attemptID,
        artifact,
      })),
    })
    return this.repository.atomic((db) => {
      const existing = db
        .query<ReviewRow, [string, string]>(
          `SELECT id,project_directory,plan_id,scope,task_id,task_ids_json,artifact,target_id,
                  target_branch,target_baseline_head,candidate_head,reviewed_head,final_commit,
                  accepted_target_head,workspace,checks_json,participants_json,state,report_json,
                  session_id,prompt_id,prompt_state,model_json,round,reason,reconciliation_reason,
                  created_at,updated_at,version
           FROM runner_integration_reviews WHERE project_directory=? AND identity_key=? LIMIT 1`,
        )
        .get(this.repository.projectDirectory, identityKey)
      if (existing) {
        if (!requestSeen(db, existing.id, input.requestID))
          appendHistory(db, {
            reviewID: existing.id,
            requestID: input.requestID,
            event: "stage-reused",
            actor,
            payload: { reason: input.reason },
            now,
          })
        return decode(existing)
      }
      const id = input.id
      db.query(
        `INSERT INTO runner_integration_reviews(
          id,project_directory,identity_key,plan_id,scope,task_id,task_ids_json,artifact,
          target_id,target_branch,target_baseline_head,candidate_head,reviewed_head,workspace,checks_json,
          participants_json,state,reason,created_at,updated_at,version
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,'staged',?,?,?,1)`,
      ).run(
        id,
        this.repository.projectDirectory,
        identityKey,
        input.planID,
        input.scope,
        input.taskID,
        JSON.stringify(input.taskIDs),
        input.artifact,
        input.targetID,
        input.targetBranch,
        input.targetBaselineHead,
        input.candidateHead,
        input.candidateHead,
        JSON.stringify(input.checks),
        JSON.stringify(input.participants),
        input.reason,
        now,
        now,
      )
      appendHistory(db, {
        reviewID: id,
        requestID: input.requestID,
        event: "staged",
        actor,
        payload: {
          scope: input.scope,
          taskID: input.taskID,
          taskIDs: input.taskIDs,
          artifact: input.artifact,
          targetID: input.targetID,
          targetBranch: input.targetBranch,
          targetBaselineHead: input.targetBaselineHead,
          candidateHead: input.candidateHead,
          checks: input.checks,
          participants: input.participants,
          reason: input.reason,
        },
        now,
      })
      const row = selectReview(db, this.repository.projectDirectory, id)
      if (!row) throw new Error("Integration review stage was not persisted")
      return decode(row)
    })
  }

  update(
    reviewID: string,
    actor: string,
    event: string,
    patch: Partial<
      Pick<
        IntegrationReviewRecord,
        | "state"
        | "reviewedHead"
        | "finalCommit"
        | "acceptedTargetHead"
        | "workspace"
        | "report"
        | "sessionID"
        | "promptID"
        | "promptState"
        | "model"
        | "round"
        | "reason"
        | "reconciliationReason"
      >
    >,
    payload: unknown,
    now: number,
    requestID?: string,
  ): IntegrationReviewRecord {
    return this.repository.atomic((db) =>
      integrationReviewUpdateIn(db, {
        projectDirectory: this.repository.projectDirectory,
        reviewID,
        requestID,
        actor,
        event,
        patch,
        payload,
        now,
      }),
    )
  }

  allocateSession(input: {
    reviewID: string
    requestID: string
    actor: string
    sessionID: string
    promptID: string
    model: IntegrationReviewRecord["model"]
    round: number
    now: number
  }): { record: IntegrationReviewRecord; allocated: boolean } {
    return this.repository.atomic((db) => {
      const current = integrationReviewIn(db, this.repository.projectDirectory, input.reviewID)
      if (!current) throw new Error("Integration review not found")
      if (current.state === "starting" || current.state === "reviewing")
        return { record: current, allocated: false }
      const updated = integrationReviewUpdateIn(db, {
        projectDirectory: this.repository.projectDirectory,
        reviewID: input.reviewID,
        requestID: input.requestID,
        actor: input.actor,
        event: "session-starting",
        patch: {
          state: "starting",
          sessionID: input.sessionID,
          promptID: input.promptID,
          promptState: "none",
          model: input.model,
          round: input.round,
        },
        payload: {
          sessionID: input.sessionID,
          promptID: input.promptID,
          model: input.model,
          round: input.round,
        },
        now: input.now,
      })
      return { record: updated, allocated: true }
    })
  }

  claimPrompt(reviewID: string, requestID: string, actor: string, now: number) {
    return this.repository.atomic((db) => {
      const row = selectReview(db, this.repository.projectDirectory, reviewID)
      if (!row || row.state !== "starting" || !row.session_id || !row.prompt_id) return false
      const result = db
        .query(
          `UPDATE runner_integration_reviews SET prompt_state='intended',updated_at=?,version=version+1
           WHERE project_directory=? AND id=? AND state='starting' AND prompt_state='none'`,
        )
        .run(now, this.repository.projectDirectory, reviewID)
      if (result.changes !== 1) return false
      appendHistory(db, {
        reviewID,
        requestID,
        event: "prompt-intended",
        actor,
        payload: { sessionID: row.session_id, promptID: row.prompt_id },
        now,
      })
      return true
    })
  }
}

export function integrationReviewUpdateIn(
  db: Database,
  input: {
    projectDirectory: string
    reviewID: string
    requestID?: string
    actor: string
    event: string
    patch: Partial<
      Pick<
        IntegrationReviewRecord,
        | "state"
        | "reviewedHead"
        | "finalCommit"
        | "acceptedTargetHead"
        | "workspace"
        | "report"
        | "sessionID"
        | "promptID"
        | "promptState"
        | "model"
        | "round"
        | "reason"
        | "reconciliationReason"
      >
    >
    payload: unknown
    now: number
  },
): IntegrationReviewRecord {
  const current = selectReview(db, input.projectDirectory, input.reviewID)
  if (!current) throw new Error("Integration review not found")
  const names: Record<string, string> = {
    state: "state",
    reviewedHead: "reviewed_head",
    finalCommit: "final_commit",
    acceptedTargetHead: "accepted_target_head",
    workspace: "workspace",
    report: "report_json",
    sessionID: "session_id",
    promptID: "prompt_id",
    promptState: "prompt_state",
    model: "model_json",
    round: "round",
    reason: "reason",
    reconciliationReason: "reconciliation_reason",
  }
  const entries = Object.entries(input.patch).filter(([key]) => names[key])
  const assignments = entries.map(([key]) => `${names[key]}=?`)
  const values: (string | number | null)[] = entries.map(([key, value]) => {
    if (key === "report" || key === "model") return value === null ? null : JSON.stringify(value)
    if (value === null || typeof value === "string" || typeof value === "number") return value
    return JSON.stringify(value)
  })
  if (input.patch.state && input.patch.state !== current.state) {
    assignments.push("state=lz_runner_transition('integrationReview',state,?)")
    values.push(input.patch.state)
  }
  assignments.push("updated_at=?", "version=version+1")
  values.push(input.now)
  db.query(
    `UPDATE runner_integration_reviews SET ${assignments.join(",")}
     WHERE project_directory=? AND id=?`,
  ).run(...values, input.projectDirectory, input.reviewID)
  appendHistory(db, {
    reviewID: input.reviewID,
    requestID: input.requestID,
    event: input.event,
    actor: input.actor,
    payload: input.payload,
    now: input.now,
  })
  const updated = selectReview(db, input.projectDirectory, input.reviewID)
  if (!updated) throw new Error("Integration review disappeared after update")
  return decode(updated)
}

export function integrationReviewIdentityIn(
  db: Database,
  input: {
    projectDirectory: string
    planID: string
    scope: IntegrationReviewRecord["scope"]
    taskID: string | null
    artifact: string
    targetID: string | null
    targetBranch: string
    targetHead: string
    taskIDs: readonly string[]
  },
): IntegrationReviewRecord | undefined {
  const taskIDs = [...input.taskIDs].sort()
  const rows = db
    .query<
      ReviewRow,
      [string, string, string, string, string, string, string | null, string, string]
    >(
      `SELECT id,project_directory,plan_id,scope,task_id,task_ids_json,artifact,target_id,
              target_branch,target_baseline_head,candidate_head,reviewed_head,final_commit,
              accepted_target_head,workspace,checks_json,participants_json,state,report_json,
              session_id,prompt_id,prompt_state,model_json,round,reason,reconciliation_reason,
              created_at,updated_at,version
       FROM runner_integration_reviews
       WHERE project_directory=? AND plan_id=? AND artifact=? AND target_branch=?
         AND scope=? AND COALESCE(target_id,'')=COALESCE(?,'') AND task_id IS ?
          AND task_ids_json=? AND accepted_target_head=? AND state IN ('accepted','landed')
       ORDER BY updated_at DESC,id DESC LIMIT 2`,
    )
    .all(
      input.projectDirectory,
      input.planID,
      input.artifact,
      input.targetBranch,
      input.scope,
      input.targetID ?? "",
      input.taskID,
      JSON.stringify(taskIDs),
      input.targetHead,
    )
  if (rows.length > 1) throw new Error("Multiple accepted Auditor reviews match this candidate")
  const record = rows[0] ? decode(rows[0]) : undefined
  return record && completeAcceptedReview(record, taskIDs) ? record : undefined
}

function completeAcceptedReview(record: IntegrationReviewRecord, taskIDs: string[]) {
  const report = record.report
  if (!report || !record.finalCommit || report.finalCommit !== record.finalCommit) return false
  const selected = report.coverage.selected
  const omitted = report.coverage.omitted.map(({ id }) => id)
  const reportCheckIDs = report.checks.map(({ id }) => id)
  const declaredCheckIDs = record.checks.map(({ id }) => id)
  const coverage = [...selected, ...omitted]
  const sourceParticipants = record.participants.map(
    ({ taskID, attemptID, artifact, baseCommit }) => ({
      taskID,
      attemptID,
      artifact,
      baseCommit,
    }),
  )
  const candidateMatches =
    report.reviewID === record.id &&
    report.candidate.head === record.reviewedHead &&
    report.candidate.stagedHead === record.candidateHead &&
    report.candidate.targetBaselineHead === record.targetBaselineHead &&
    report.candidate.artifact === record.artifact &&
    report.candidate.targetBranch === record.targetBranch &&
    JSON.stringify(report.candidate.participants) === JSON.stringify(sourceParticipants) &&
    report.candidate.targetID === record.targetID &&
    JSON.stringify(report.candidate.taskIDs.toSorted()) === JSON.stringify(taskIDs)
  const coverageMatches =
    new Set(coverage).size === coverage.length &&
    coverage.length === declaredCheckIDs.length &&
    JSON.stringify(coverage.toSorted()) === JSON.stringify(declaredCheckIDs.toSorted()) &&
    JSON.stringify(reportCheckIDs.toSorted()) === JSON.stringify(selected.toSorted())
  return (
    candidateMatches &&
    coverageMatches &&
    !report.findings.some(({ disposition }) => disposition === "open") &&
    report.coverage.uncertain.length === 0 &&
    !report.checks.some(({ result, exitCode }) => result !== "passed" || exitCode !== 0)
  )
}
