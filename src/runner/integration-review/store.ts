import { taskPhase, assignTaskPhase } from "../task-phase.ts"
import type { Database } from "bun:sqlite"
import type { TaskRepository } from "../../storage.ts"
import { planIs } from "../identity-read.ts"
import type { RunnerStore } from "../store.ts"
import {
  IntegrationReviewRecordSchema,
  type IntegrationReviewCompletion,
  type IntegrationReviewRecord,
} from "./contract.ts"
import { INTEGRATION_REVIEW_EVENT } from "./schema.ts"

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
  baseline_head: string
  candidate_head: string
  final_commit: string | null
  workspace: string | null
  checks_json: string
  participants_json: string
  state: string
  report_json: string | null
  problems_json: string
  architect_session_id: string
  session_id: string | null
  prompt_id: string | null
  prompt_sent: number
  model_json: string | null
  round: number
  reason: string
  instructions: string | null
  detail: string | null
  completion_json: string | null
  created_at: number
  updated_at: number
  version: number
}

const COLUMNS = `review.id,review.project_directory,review.plan_id,review.scope,review.task_id,
  review.task_ids_json,review.artifact,review.target_id,review.target_branch,review.baseline_head,
  review.candidate_head,review.final_commit,review.workspace,review.checks_json,
  review.participants_json,review.state,review.report_json,review.problems_json,
  review.architect_session_id,review.session_id,review.prompt_id,review.prompt_sent,
  review.model_json,review.round,review.reason,review.instructions,review.detail,
  review.completion_json,
  review.created_at,review.updated_at,review.version`

const parsed = (value: string | null): unknown => (value === null ? null : JSON.parse(value))

function decode(row: ReviewRow): IntegrationReviewRecord {
  return IntegrationReviewRecordSchema.parse({
    id: row.id,
    projectDirectory: row.project_directory,
    planID: row.plan_id,
    scope: row.scope,
    taskID: row.task_id,
    taskIDs: parsed(row.task_ids_json),
    artifact: row.artifact,
    targetID: row.target_id,
    targetBranch: row.target_branch,
    baselineHead: row.baseline_head,
    candidateHead: row.candidate_head,
    finalCommit: row.final_commit,
    workspace: row.workspace,
    checks: parsed(row.checks_json),
    participants: parsed(row.participants_json),
    state: row.state,
    report: row.report_json === null ? null : parsed(row.report_json),
    completion: row.completion_json === null ? null : parsed(row.completion_json),
    problems: parsed(row.problems_json),
    architectSessionID: row.architect_session_id,
    sessionID: row.session_id,
    promptID: row.prompt_id,
    promptSent: row.prompt_sent === 1,
    model: parsed(row.model_json),
    round: row.round,
    reason: row.reason,
    instructions: row.instructions,
    detail: row.detail,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  })
}

/** Reviews of one project matching `where`, with the plan joined as `plan`. */
function select(
  db: Database,
  projectDirectory: string,
  where: string,
  binds: (string | number | null)[],
  order = "review.created_at,review.id",
  limit = -1,
) {
  return db
    .query<ReviewRow, (string | number | null)[]>(
      `SELECT ${COLUMNS} FROM runner_integration_reviews review
       JOIN runner_plans plan ON plan.id=review.plan_id
       WHERE review.project_directory=? AND ${where} ORDER BY ${order} LIMIT ?`,
    )
    .all(projectDirectory, ...binds, limit)
    .map(decode)
}

export function integrationReviewIn(db: Database, projectDirectory: string, reviewID: string) {
  return select(db, projectDirectory, "review.id=?", [reviewID])[0]
}

/** Read the exact review and its evidence only while every decision assignment still agrees. */
export function boundReviewDecisionIn(
  db: Database,
  projectDirectory: string,
  notice: { reviewID: string; planID: string; round: number; state: "reported" | "stopped" },
  sessionID: string,
) {
  return select(
    db,
    projectDirectory,
    `review.id=? AND review.plan_id=? AND review.round=? AND review.state=?
      AND json_array_length(review.task_ids_json)>0
      AND NOT EXISTS (SELECT 1 FROM json_each(review.task_ids_json) task WHERE NOT EXISTS
        (SELECT 1 FROM runner_task_phases phase WHERE phase.task_id=task.value
           AND phase.plan_id=review.plan_id AND phase.operation_id=review.id
           AND phase.phase=CASE review.state WHEN 'stopped' THEN 'auditWaiting' ELSE 'decision' END
           AND phase.session_id=?))`,
    [notice.reviewID, notice.planID, notice.round, notice.state, sessionID],
    undefined,
    1,
  )[0]
}

export function integrationReviewsForTaskIn(
  db: Database,
  projectDirectory: string,
  taskID: string,
  limit: number,
) {
  return select(
    db,
    projectDirectory,
    "EXISTS (SELECT 1 FROM json_each(review.task_ids_json) WHERE value=?)",
    [taskID],
    "review.updated_at DESC,review.id DESC",
    limit,
  )
}

type ReviewScope = Pick<IntegrationReviewRecord, "planID" | "scope" | "taskID" | "targetBranch">

/** Reviews of one landing scope and branch, newest first. */
export function integrationReviewsForScopeIn(
  db: Database,
  projectDirectory: string,
  scope: ReviewScope,
) {
  return select(
    db,
    projectDirectory,
    "review.plan_id=? AND review.scope=? AND review.task_id IS ? AND review.target_branch=?",
    [scope.planID, scope.scope, scope.taskID, scope.targetBranch],
    "review.created_at DESC,review.rowid DESC",
  )
}

export class IntegrationReviewStore {
  constructor(private readonly repository: TaskRepository) {}

  private select(where: string, binds: (string | number | null)[], order?: string, limit?: number) {
    return this.repository.read((db) =>
      select(db, this.repository.projectDirectory, where, binds, order, limit),
    )
  }

  get(reviewID: string): IntegrationReviewRecord | undefined {
    return this.select("review.id=?", [reviewID])[0]
  }

  forSession(sessionID: string): IntegrationReviewRecord | undefined {
    return this.select("review.session_id=?", [sessionID], "review.updated_at DESC", 1)[0]
  }

  forPlan(planID: string, limit: number) {
    return this.select(
      "review.plan_id=?",
      [planID],
      "review.created_at DESC,review.rowid DESC",
      limit,
    )
  }

  landedForTarget(targetID: string) {
    return this.select(
      "review.target_id=? AND review.state='landed'",
      [targetID],
      "review.updated_at DESC,review.rowid DESC",
      1,
    )[0]
  }

  forTask(taskID: string, limit: number) {
    return this.repository.read((db) =>
      integrationReviewsForTaskIn(db, this.repository.projectDirectory, taskID, limit),
    )
  }

  /**
   * The tick's working set: live rounds, an unsettled worktree effect, a cancelled plan's reviews,
   * and a slot request a settled review left queued.
   */
  needingAdvance() {
    return this.select(
      `(EXISTS (SELECT 1 FROM runner_task_phases a WHERE a.operation_id=review.id AND a.phase IN ('auditAssigned','audit'))
        OR EXISTS (SELECT 1 FROM runner_effects effect
          WHERE effect.plan_id=review.plan_id AND effect.kind='integration-review-worktree'
            AND effect.state IN ('intended','uncertain')
            AND json_extract(effect.payload,'$.reviewID')=review.id)
        OR (plan.state='cancelled' AND review.state IN ('running','staged','reported','stopped','rejected'))
        OR (review.state IN ('rejected','superseded')
          AND EXISTS (SELECT 1 FROM delegated_agent_admissions admission
            WHERE admission.kind='native' AND admission.state='queued'
              AND admission.parent_session_id=review.architect_session_id
              AND admission.tool_call_id='integration-review:'||review.id||':'||review.round)))`,
      [],
    )
  }

  history(record: IntegrationReviewRecord, after = 0, limit = 100) {
    const rows = this.repository.read((db) =>
      db
        .query<
          { id: number; payload: string; created_at: number },
          [string, string, string, number, number]
        >(
          `SELECT id,payload,created_at FROM runner_transitions
           WHERE ${planIs(db, "runner_transitions")} AND event=?
             AND json_extract(payload,'$.reviewID')=? AND id>? ORDER BY id LIMIT ?`,
        )
        .all(record.planID, INTEGRATION_REVIEW_EVENT, record.id, after, limit + 1),
    )
    const items = rows.slice(0, limit).map((row) => ({
      sequence: row.id,
      createdAt: row.created_at,
      ...(JSON.parse(row.payload) as { event: string; actor: string }),
    }))
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.sequence : null }
  }
}

type Patch = Partial<
  Pick<
    IntegrationReviewRecord,
    | "state"
    | "finalCommit"
    | "workspace"
    | "report"
    | "problems"
    | "architectSessionID"
    | "sessionID"
    | "promptID"
    | "promptSent"
    | "model"
    | "round"
    | "instructions"
    | "detail"
  >
> & { completion?: IntegrationReviewCompletion | null }

const PATCH_COLUMNS: Record<Exclude<keyof Patch, "completion">, string> = {
  state: "state",
  finalCommit: "final_commit",
  workspace: "workspace",
  report: "report_json",
  problems: "problems_json",
  architectSessionID: "architect_session_id",
  sessionID: "session_id",
  promptID: "prompt_id",
  promptSent: "prompt_sent",
  model: "model_json",
  round: "round",
  instructions: "instructions",
  detail: "detail",
}

export function recordReviewEvent(
  store: RunnerStore,
  review: Pick<IntegrationReviewRecord, "id" | "planID" | "taskID">,
  actor: string,
  event: string,
  detail: unknown,
) {
  store.record(review.planID, review.taskID, INTEGRATION_REVIEW_EVENT, {
    reviewID: review.id,
    event,
    actor,
    detail,
  })
}

/**
 * The one write path of a staged review: the change is computed from the row as it is inside the
 * transaction, so a report that arrived while the caller awaited the host is never overwritten.
 */
export function reviseReview(
  store: RunnerStore,
  reviewID: string,
  input: { actor: string; event: string; now: number },
  change: (current: IntegrationReviewRecord) => Patch | undefined,
): IntegrationReviewRecord | undefined {
  return store.atomic((db) => {
    const directory = store.repository.projectDirectory
    const current = integrationReviewIn(db, directory, reviewID)
    if (!current) throw new Error("Integration review not found")
    const patch = change(current)
    if (!patch) return undefined
    const entries = Object.entries(patch) as [keyof Patch, Patch[keyof Patch]][]
    const values: (string | number | null)[] = []
    const assignments: string[] = []
    for (const [key, value] of entries) {
      if (key === "completion") {
        assignments.push("completion_json=?")
        values.push(value === null ? null : JSON.stringify(value))
        continue
      }
      assignments.push(
        key === "state" && patch.state !== current.state
          ? "state=lz_runner_transition('integrationReview',state,?)"
          : `${PATCH_COLUMNS[key]}=?`,
      )
      values.push(
        typeof value === "boolean"
          ? Number(value)
          : typeof value === "object" && value !== null
            ? JSON.stringify(value)
            : (value ?? null),
      )
    }
    db.query(
      `UPDATE runner_integration_reviews SET ${[...assignments, "updated_at=?", "version=version+1"].join(",")}
       WHERE id=?`,
    ).run(...values, input.now, reviewID)
    const upgrading = db
      .query("SELECT 1 FROM runner_phase_upgrade_reviews WHERE review_id=?")
      .get(current.id)
    if (
      patch.state === "reported" &&
      !upgrading &&
      current.taskIDs.some((id) => taskPhase(db, id)?.operation_id !== current.id)
    )
      throw new Error("The task has moved to another assignment; end this Auditor turn")
    if (patch.state && ["landed", "rejected", "superseded"].includes(patch.state))
      db.query("DELETE FROM runner_task_phase_returns WHERE operation_id=?").run(current.id)
    if (upgrading && patch.state && ["landed", "rejected", "superseded"].includes(patch.state))
      db.query("DELETE FROM runner_phase_upgrade_reviews WHERE review_id=?").run(current.id)
    if (upgrading && patch.state !== "running") {
      // Keep a native submission even when its upgraded check still owns the task.
      recordReviewEvent(store, current, input.actor, input.event, patch)
      return integrationReviewIn(db, directory, reviewID)!
    }
    if (patch.state === "running" || patch.state === "reported" || patch.state === "stopped") {
      const phase =
        patch.state === "running"
          ? patch.promptSent
            ? "audit"
            : "auditAssigned"
          : patch.state === "reported"
            ? "settling"
            : "auditWaiting"
      const session =
        phase === "auditWaiting"
          ? current.architectSessionID
          : (patch.sessionID ?? current.sessionID)
      for (const taskID of current.taskIDs)
        assignTaskPhase(db, current.planID, taskID, phase, current.id, session)
    } else if (patch.promptSent && current.state === "running") {
      for (const id of current.taskIDs)
        assignTaskPhase(db, current.planID, id, "audit", current.id, current.sessionID)
    } else if (patch.state && ["landed", "rejected", "superseded"].includes(patch.state)) {
      for (const taskID of current.taskIDs) {
        const assignment = taskPhase(db, taskID)
        if (assignment?.operation_id !== current.id) continue
        const draining =
          current.sessionID && ["auditAssigned", "audit", "settling"].includes(assignment.phase)
        if (draining)
          assignTaskPhase(db, current.planID, taskID, "retiring", current.id, current.sessionID)
        else assignTaskPhase(db, current.planID, taskID, "available", current.id, null)
      }
      db.query(
        "UPDATE runner_task_phases SET operation_id=NULL WHERE phase='available' AND operation_id=?",
      ).run(current.id)
    }
    recordReviewEvent(store, current, input.actor, input.event, patch)
    return integrationReviewIn(db, directory, reviewID)!
  })
}

type StagedReview = Pick<
  IntegrationReviewRecord,
  | "planID"
  | "scope"
  | "taskID"
  | "taskIDs"
  | "artifact"
  | "targetID"
  | "targetBranch"
  | "baselineHead"
  | "candidateHead"
  | "checks"
  | "participants"
  | "architectSessionID"
  | "reason"
>

/** A changed candidate supersedes the scope's unlanded reviews; the same candidate is joined. */
export function stageReview(
  store: RunnerStore,
  review: StagedReview,
  now: number,
  actor = review.architectSessionID,
) {
  return store.atomic((db) => {
    const directory = store.repository.projectDirectory
    const unlanded = integrationReviewsForScopeIn(db, directory, review).filter(({ state }) =>
      ["staged", "running", "reported", "stopped"].includes(state),
    )
    const same = unlanded.find(
      (existing) =>
        existing.candidateHead === review.candidateHead &&
        existing.artifact === review.artifact &&
        JSON.stringify(existing.participants) === JSON.stringify(review.participants),
    )
    if (same) return { review: same, superseded: [] }
    const id = crypto.randomUUID()
    const superseded = unlanded.map((existing) =>
      reviseReview(store, existing.id, { actor, event: "superseded", now }, () => ({
        state: "superseded",
        detail: `Review ${id} stages a different candidate`,
      }))!,
    )
    db.query(
      `INSERT INTO runner_integration_reviews(
         id,project_directory,plan_id,scope,task_id,task_ids_json,artifact,target_id,target_branch,
         baseline_head,candidate_head,checks_json,participants_json,state,architect_session_id,
         reason,created_at,updated_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'staged',?,?,?,?)`,
    ).run(
      id,
      directory,
      review.planID,
      review.scope,
      review.taskID,
      JSON.stringify(review.taskIDs),
      review.artifact,
      review.targetID,
      review.targetBranch,
      review.baselineHead,
      review.candidateHead,
      JSON.stringify(review.checks),
      JSON.stringify(review.participants),
      review.architectSessionID,
      review.reason,
      now,
      now,
    )
    recordReviewEvent(
      store,
      { id, planID: review.planID, taskID: review.taskID },
      actor,
      "staged",
      review,
    )
    return { review: integrationReviewIn(db, directory, id)!, superseded }
  })
}
