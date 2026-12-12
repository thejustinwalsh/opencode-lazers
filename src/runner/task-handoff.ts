import { planIs } from "./identity-read.ts"
import { readStackTaskIn } from "./stack-watch/store.ts"
import { readTaskPrDeliveryIn } from "../code-review/integrations/task-delivery.ts"
import { readPublicationIn } from "./publication/store.ts"
import { stagedCompletion } from "./task-completion.ts"
import { attemptWorkerAgent } from "./worker-agent.ts"
import { isTakeoverAttempt } from "../recovery/detector.ts"
import { TaskHandoffSchema, type TaskHandoff } from "../tasks/handoff-contract.ts"
import { nextDuty } from "./task-handoff-view.ts"
import type { Database } from "bun:sqlite"
import { SelfEvaluationPacket } from "./completion-packet.ts"
import { checkSucceeded } from "./checks.ts"
import {
  IntegrationReviewCompletionSchema,
  IntegrationReviewReportSchema,
} from "./integration-review/contract.ts"
import type { TaskPhase } from "./task-phase.ts"
import { taskPhaseSessionActor } from "./lifecycle-machines.ts"

type Attempt = {
  id: string
  message_id: string
  session_id: string
  policy: string
  state: string
  artifact: string | null
}
type Assignment = {
  task_id: string
  plan_id: string
  phase: TaskPhase
  operation_id: string | null
  session_id: string | null
}
type Review = {
  id: string
  state: string
  session_id: string | null
  architect_session_id: string
  prompt_id: string | null
  report_json: string | null
  completion_json: string | null
  problems_json: string
}

const parsed = (value: string | null): unknown => {
  if (value === null) return null
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

function reviewFor(db: Database, project: string, operationID: string | null) {
  if (!operationID) return undefined
  if (
    !db
      .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_integration_reviews'")
      .get()
  )
    return undefined
  return db
    .query<Review, [string, string]>(
      `SELECT id,state,session_id,architect_session_id,prompt_id,report_json,completion_json,problems_json
       FROM runner_integration_reviews WHERE project_directory=? AND id=? LIMIT 1`,
    )
    .get(project, operationID)
}

function phaseRole(phase: TaskPhase, attempt: Attempt | undefined): string {
  const sessionActor = taskPhaseSessionActor(phase)
  if (sessionActor === "worker" && attempt)
    return isTakeoverAttempt(attempt.policy)
      ? "architect"
      : (attemptWorkerAgent(attempt.policy) ?? "worker")
  return sessionActor === "auditor" || sessionActor === "architect" ? sessionActor : "runtime"
}

function resultFor(db: Database, attempt: Attempt | undefined) {
  if (!attempt) return undefined
  if (
    !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_task_results'").get()
  )
    return undefined
  return db
    .query<
      {
        input_id: string
        assistant_id: string | null
        call_id: string | null
        result: string | null
        packet: string | null
        route_state: string | null
        failure_count: number | null
        failure_limit: number | null
        jev_feedback: string | null
      },
      [string, string]
    >(
      `SELECT input_id,assistant_id,call_id,result,packet,route_state,failure_count,failure_limit,jev_feedback
       FROM runner_task_results WHERE attempt_id=? AND assignment_id=? ORDER BY rowid DESC LIMIT 1`,
    )
    .get(attempt.id, attempt.message_id)
}

function checksFor(db: Database, attempt: Attempt | undefined) {
  if (
    !attempt ||
    !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_evidence'").get()
  )
    return []
  const pageSize = 128
  const rows: Array<{
    rowID: number
    id: string
    artifact: string | null
    checkID: string | null
    exitCode: number | null
    timedOut: number | null
    aborted: number | null
    phasesComplete: number | null
  }> = []
  let afterRowID = 0
  for (;;) {
    const page = db
      .query<(typeof rows)[number], [string, number, number]>(
        `SELECT rowid AS rowID,id,artifact,json_extract(body,'$.id') AS checkID,
           json_extract(body,'$.exitCode') AS exitCode,json_extract(body,'$.timedOut') AS timedOut,
           json_extract(body,'$.aborted') AS aborted,json_extract(body,'$.phasesComplete') AS phasesComplete
         FROM runner_evidence
         WHERE attempt_id=? AND kind='verification' AND json_valid(body) AND rowid>?
         ORDER BY rowid ASC LIMIT ?`,
      )
      .all(attempt.id, afterRowID, pageSize)
    rows.push(...page)
    if (page.length < pageSize) break
    afterRowID = page[page.length - 1]!.rowID
  }
  return rows
    .reverse()
    .map(({ id, artifact, checkID, exitCode, timedOut, aborted, phasesComplete }) => ({
      id,
      artifact,
      checkID,
      exitCode,
      outcome:
        exitCode === null
          ? "unknown"
          : checkSucceeded({
                exitCode,
                timedOut: !!timedOut,
                aborted: !!aborted,
                phasesComplete: phasesComplete !== 0,
              })
            ? "passed"
            : "failed",
    }))
}

function authoredReport(value: unknown): NonNullable<TaskHandoff["integrationReview"]>["report"] {
  const parsedReport = IntegrationReviewReportSchema.safeParse(value)
  return parsedReport.success ? parsedReport.data : null
}

function authoredCompletion(
  value: unknown,
): NonNullable<TaskHandoff["integrationReview"]>["completion"] {
  const parsedCompletion = IntegrationReviewCompletionSchema.safeParse(value)
  if (!parsedCompletion.success) return null
  const completion = parsedCompletion.data
  const packet = SelfEvaluationPacket.safeParse(completion.packet)
  return {
    routeState: completion.routeState,
    failureCount: completion.failureCount,
    failureLimit: completion.failureLimit,
    score: completion.score ?? null,
    feedback: completion.feedback ?? null,
    packet: packet.success ? packet.data : null,
  }
}

function completionSummary(
  value:
    | Pick<
        NonNullable<ReturnType<typeof resultFor>>,
        "route_state" | "failure_count" | "failure_limit" | "jev_feedback"
      >
    | NonNullable<TaskHandoff["integrationReview"]>["completion"]
    | undefined,
): TaskHandoff["binding"]["completion"] {
  if (!value || value === null) return undefined
  if ("routeState" in value) {
    return {
      routeState: value.routeState,
      failureCount: value.failureCount,
      failureLimit: value.failureLimit,
      ...(value.feedback ? { feedback: value.feedback } : {}),
    }
  }
  if (!value.route_state || value.failure_count === null || value.failure_limit === null)
    return undefined
  return {
    routeState: value.route_state,
    failureCount: value.failure_count,
    failureLimit: value.failure_limit,
    ...(value.jev_feedback ? { feedback: value.jev_feedback } : {}),
  }
}

function authoredResult(value: unknown): NonNullable<TaskHandoff["acceptedResult"]>["result"] {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {}
  const summary = typeof record.summary === "string" ? record.summary : null
  if (value === null) return null
  const strings = (list: unknown[]) =>
    list.filter((entry): entry is string => typeof entry === "string")
  return {
    ...record,
    summary,
    evidence: Array.isArray(record.evidence) ? strings(record.evidence) : [],
    ...(Array.isArray(record.findings) && { findings: strings(record.findings) }),
    ...(Array.isArray(record.observations) && { observations: strings(record.observations) }),
    ...(typeof record.decision === "string" && { decision: record.decision }),
  }
}

// Older databases may not have initialized Code Review. Read only this task's target,
// including when a legacy integration target has many other member tasks.
function targetForHandoff(db: Database, project: string, taskID: string) {
  if (
    !db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='code_review_integration_target_tasks'",
      )
      .get()
  )
    return undefined
  const deliveryColumns = db
    .query(
      "SELECT 1 FROM pragma_table_info('code_review_integration_targets') WHERE name='landing_task_id'",
    )
    .get()
    ? ", t.remote_name, t.repository, t.landing_task_id, t.merge_policy, t.stack_policy"
    : ""
  const row = db
    .query<
      {
        target_id: string
        branch: string
        base_branch: string
        pull_request_json: string | null
        remote_name?: string | null
        repository?: string | null
        landing_task_id?: string | null
        merge_policy?: string | null
        stack_policy?: string | null
      },
      [string, string]
    >(
      `SELECT t.target_id, t.branch, t.base_branch, t.pull_request_json${deliveryColumns}
       FROM code_review_integration_target_tasks m JOIN code_review_integration_targets t
       ON t.project_directory=m.project_directory AND t.target_id=m.target_id
     WHERE m.project_directory=? AND m.task_id=?`,
    )
    .get(project, taskID)
  if (!row) return
  const publication =
    row.landing_task_id &&
    db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_publications'").get()
      ? readPublicationIn(db, project, row.target_id)
      : undefined
  const stack =
    row.pull_request_json &&
    db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_stack_watches'").get()
      ? readStackTaskIn(db, project, row.target_id)
      : undefined
  const prDelivery = readTaskPrDeliveryIn(db, project, row.target_id)
  const landingTaskID =
    row.landing_task_id ??
    (prDelivery &&
      db
        .query<{ task_id: string }, [string, string]>(
          "SELECT task_id FROM runner_pr_deliveries WHERE project_directory=? AND target_id=?",
        )
        .get(project, row.target_id)?.task_id)
  return {
    ...(stack && { stack }),
    ...(prDelivery && { delivery: prDelivery }),
    ...(publication && {
      publication: {
        state: publication.state,
        reviewedCommit: publication.reviewedCommit,
        reason: publication.reason,
        nextAttemptAt: publication.nextAttemptAt,
      },
    }),
    id: row.target_id,
    branch: row.branch,
    baseBranch: row.base_branch,
    pullRequest: parsed(row.pull_request_json),
    ...(landingTaskID && {
      remote: row.remote_name,
      repository: row.repository,
      landingTaskID,
      mergePolicy: row.merge_policy,
      stackPolicy: row.stack_policy,
    }),
  }
}

export function reviewedParentRelationsForTask(
  db: Database,
  project: string,
  taskID: string,
): { reviewedParentTaskID?: string; reviewedChildTaskIDs: string[] } | undefined {
  if (
    !db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_reviewed_parent_refs'",
      )
      .get()
  )
    return undefined
  const parent = db
    .query<{ parent_task_id: string }, [string, string]>(
      `SELECT parent_task_id FROM runner_reviewed_parent_refs
       WHERE project_directory=? AND child_task_id=? LIMIT 1`,
    )
    .get(project, taskID)
  const children: string[] = []
  const childPage = db.query<{ child_task_id: string }, [string, string, string]>(
    `SELECT child_task_id FROM runner_reviewed_parent_refs
       WHERE project_directory=? AND parent_task_id=? AND child_task_id>? ORDER BY child_task_id LIMIT 100`,
  )
  let after = ""
  while (true) {
    const page = childPage.all(project, taskID, after)
    for (const row of page) children.push(row.child_task_id)
    if (page.length < 100) break
    after = page[page.length - 1]!.child_task_id
  }
  if (!parent && !children.length) return undefined
  return {
    ...(parent ? { reviewedParentTaskID: parent.parent_task_id } : {}),
    reviewedChildTaskIDs: children,
  }
}

/** Surface retained edits even when the successor already has its own attempt and artifact. */
function retainedWorkspaceForHandoff(db: Database, planID: string, taskID: string) {
  const row = db
    .query<{ payload: string; event: string }, [string, string]>(
      `SELECT payload,event FROM runner_transitions
       WHERE ${planIs(db, "runner_transitions")} AND task_id=?
         AND event IN ('COMMITTED_WORKSPACE_DRIFT','COMMITTED_WORKSPACE_DRIFT_UNKNOWN')
       ORDER BY id DESC LIMIT 1`,
    )
    .get(planID, taskID)
  if (!row) return
  const drift = JSON.parse(row.payload) as {
    workspace: string
    approvedArtifact: string
    head?: string
    headChanged?: boolean
    paths?: string[]
  }
  return {
    directory: drift.workspace,
    approvedArtifact: drift.approvedArtifact,
    head: drift.head ?? null,
    headChanged: drift.headChanged,
    ...(row.event === "COMMITTED_WORKSPACE_DRIFT_UNKNOWN" ? { driftUnknown: true } : {}),
    dirtyPaths: drift.paths ?? [],
  }
}

/** Read current phase authority plus accepted predecessor evidence for one task. */
export function taskHandoff(
  db: Database,
  input: { projectDirectory: string; taskID: string; planID?: string },
): TaskHandoff | undefined {
  if (
    !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_task_phases'").get()
  )
    return undefined
  const assignment = db
    .query<Assignment, [string]>(
      "SELECT task_id,plan_id,phase,operation_id,session_id FROM runner_task_phases WHERE task_id=?",
    )
    .get(input.taskID)
  if (!assignment || (input.planID && assignment.plan_id !== input.planID)) return undefined
  const placement = db
    .query<
      { state: string; plan_state: string; owner: string; reason: string | null },
      [string, string]
    >(
      "SELECT n.state,p.state AS plan_state,p.owner,coalesce(n.reason,p.reason) AS reason FROM runner_nodes n JOIN runner_plans p ON p.id=n.plan_id WHERE n.plan_id=? AND n.task_id=?",
    )
    .get(assignment.plan_id, input.taskID)
  if (!placement) return undefined
  // A terminal mechanical failure releases the operation. Its retained result remains available
  // while the Architect resolves the hold or a new worker corrects the previous attempt.
  const prior = db
    .query<{ id: string; session_id: string; feedback: string }, [string, string]>(
      `SELECT a.id,a.session_id,json_extract(r.verdict,'$') AS feedback
     FROM runner_attempts a JOIN runner_task_results r ON r.attempt_id=a.id AND r.assignment_id=a.message_id
     WHERE a.task_id=?1 AND a.plan_id=?2 AND a.state IN ('failed','exhausted') AND r.route_state='failed'
       AND json_valid(r.verdict) AND json_type(r.verdict)='text'
       AND a.number=(SELECT MAX(number) FROM runner_attempts WHERE task_id=?1 AND plan_id=?2 AND state IN ('failed','exhausted','accepted','cancelled'))
     ORDER BY r.rowid DESC LIMIT 1`,
    )
    .get(input.taskID, assignment.plan_id)
  const currentAttempt = assignment.operation_id
    ? (db
        .query<Attempt, [string]>(
          "SELECT id,message_id,session_id,policy,state,artifact FROM runner_attempts WHERE id=?",
        )
        .get(assignment.operation_id) ?? undefined)
    : undefined
  const review = reviewFor(db, input.projectDirectory, assignment.operation_id) ?? undefined
  const acceptedAttempt =
    db
      .query<Attempt, [string, string]>(
        `SELECT id,message_id,session_id,policy,state,artifact FROM runner_attempts
       WHERE project_directory=? AND task_id=? AND state='accepted'
       ORDER BY number DESC,started_at DESC,id DESC LIMIT 1`,
      )
      .get(input.projectDirectory, input.taskID) ?? undefined
  const currentResult = resultFor(db, currentAttempt)
  const acceptedResultRow = resultFor(db, acceptedAttempt)
  const evidence = checksFor(db, currentAttempt ?? acceptedAttempt)
  const role = phaseRole(assignment.phase, currentAttempt)
  const reviewCompletion = authoredCompletion(parsed(review?.completion_json ?? null))
  const auditorBound = !!review?.session_id && assignment.session_id === review.session_id
  const workerLimit = currentAttempt && stagedCompletion(currentAttempt)
  const completion = auditorBound
    ? completionSummary(reviewCompletion)
    : workerLimit
      ? (completionSummary(currentResult) ?? {
          routeState: "awaiting_work",
          failureCount: 0,
          failureLimit: workerLimit,
        })
      : undefined
  const binding: TaskHandoff["binding"] = {
    taskID: input.taskID,
    architectSessionID:
      (taskPhaseSessionActor(assignment.phase) === "architect" && assignment.session_id) ||
      review?.architect_session_id ||
      placement.owner,
    phase: assignment.phase,
    operationID: assignment.operation_id,
    attemptID: currentAttempt?.id,
    sessionID: assignment.session_id,
    role,
    inputID: auditorBound
      ? (review.prompt_id ?? undefined)
      : (currentResult?.input_id ?? currentAttempt?.message_id),
    assistantID: currentResult?.assistant_id ?? undefined,
    callID: currentResult?.call_id ?? undefined,
    reviewID: review?.id,
    completion,
  }
  const retainedWorkspace = retainedWorkspaceForHandoff(db, assignment.plan_id, input.taskID)
  const packet = SelfEvaluationPacket.safeParse(parsed(acceptedResultRow?.packet ?? null))
  const acceptedResult = acceptedAttempt
    ? {
        attemptID: acceptedAttempt.id,
        artifact: acceptedAttempt.artifact,
        result: authoredResult(parsed(acceptedResultRow?.result ?? null)),
        routeState: stagedCompletion(acceptedAttempt)
          ? (acceptedResultRow?.route_state ?? null)
          : null,
        packet: packet.success ? packet.data : null,
      }
    : undefined
  const acceptedNotice =
    acceptedAttempt &&
    db
      .query<{ fallow: string | null; scope: string | null }, [string, string, string]>(
        `SELECT json_extract(payload,'$.fallow') AS fallow, json_extract(payload,'$.scope') AS scope
     FROM runner_outbox WHERE json_valid(payload) AND json_extract(payload,'$.status')='task-accepted'
       AND json_extract(payload,'$.attemptID')=? AND plan_id=? AND json_extract(payload,'$.taskID')=?
     ORDER BY rowid DESC LIMIT 1`,
      )
      .get(acceptedAttempt.id, assignment.plan_id, input.taskID)
  const acceptedChecks =
    acceptedNotice && (acceptedNotice.fallow || acceptedNotice.scope)
      ? TaskHandoffSchema.shape.acceptedChecks.safeParse({
          ...(acceptedNotice.fallow ? { fallow: parsed(acceptedNotice.fallow) } : {}),
          ...(acceptedNotice.scope ? { scope: parsed(acceptedNotice.scope) } : {}),
        })
      : undefined
  const report = review ? authoredReport(parsed(review.report_json)) : null
  const problems = review ? parsed(review.problems_json) : []
  const integrationReview = review
    ? {
        reviewID: review.id,
        state: review.state,
        report,
        completion: reviewCompletion,
        concerns: report?.concerns ?? [],
        problems: Array.isArray(problems)
          ? problems.filter((p): p is string => typeof p === "string").map((problem) => problem)
          : [],
      }
    : undefined
  const target = targetForHandoff(db, input.projectDirectory, input.taskID)
  const landingDelivery = target?.landingTaskID === input.taskID ? target.delivery : undefined
  const recordedLanding =
    landingDelivery?.state === "merged" &&
    (placement.plan_state === "integrated" ||
      !!db
        .query(
          `SELECT 1 FROM runner_transitions WHERE ${planIs(db, "runner_transitions")}
         AND ((task_id=? AND event='TASK_INTEGRATION_RECORDED') OR (task_id IS NULL AND event='INTEGRATION_RECORDED'))
         AND json_extract(payload,'$.targetID')=? AND json_type(payload,'$.mergedDelivery')='object' LIMIT 1`,
        )
        .get(assignment.plan_id, input.taskID, target!.id))
  return TaskHandoffSchema.parse({
    binding,
    target,
    stackRelations: reviewedParentRelationsForTask(db, input.projectDirectory, input.taskID),
    ...(retainedWorkspace ? { retainedWorkspace } : {}),
    taskState: placement.state,
    planState: placement.plan_state,
    reason: placement.reason ?? null,
    ...(prior
      ? {
          lastFailure: {
            attemptID: prior.id,
            sessionID: prior.session_id,
            feedback: prior.feedback,
          },
        }
      : {}),
    ...(acceptedResult ? { acceptedResult } : {}),
    ...(acceptedChecks?.success ? { acceptedChecks: acceptedChecks.data } : {}),
    checkEvidence: evidence,
    ...(integrationReview ? { integrationReview } : {}),
    nextDuty: nextDuty(
      assignment.phase,
      role,
      !["cancelling", "cancelled"].includes(placement.plan_state) &&
        (placement.state === "accepted" || recordedLanding)
        ? landingDelivery
        : undefined,
      recordedLanding,
    ),
  })
}
