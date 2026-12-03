import { workerHasBackgroundWork, type HostSession } from "./host.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import { setTimeout as delay } from "node:timers/promises"
import { messageID } from "./runtime-helpers.ts"
import type { DelegatedAgentCapacity } from "./delegated-agent-capacity.ts"
import type { commitArtifact } from "./artifacts.ts"
import type { Database } from "bun:sqlite"
import { z } from "zod"
import type { AttemptRow, RunnerStore } from "./store.ts"
import { lifecycleTransition } from "./lifecycle-machines.ts"

const text = z.string().trim().min(1).max(2000)
const evidence = z.array(text).min(1).max(12)
const result = z.strictObject({ summary: text, selfEvaluation: text, evidence })
export const completionContracts = {
  "lz-complete-implementation": result,
  "lz-complete-audit": result.extend({ findings: z.array(text).max(12) }),
  "lz-complete-verification": result.extend({ observations: evidence }),
  "lz-complete-architect-task": result.extend({ decision: text }),
  "lz-complete-task": result,
}
export type CompletionTool = keyof typeof completionContracts

/** A native restart can supply a replacement input, but it must author its own result. */
export function assignedSubmissionInput(
  native: { inputID: string; restartInputs: readonly string[] } | undefined,
  assigned: string | null,
  acceptsSteering?: (id: string) => boolean,
) {
  return (
    !!native &&
    !!assigned &&
    (native.inputID === assigned ||
      native.restartInputs.includes(assigned) ||
      !!acceptsSteering?.(native.inputID))
  )
}

export function finishedSubmissionInput(
  worker: HostSession | null | undefined,
  assigned: string | null,
  acceptsSteering?: (id: string) => boolean,
) {
  const turn = worker?.turn
  if (
    !worker ||
    !turn?.inputID ||
    turn.state !== "completed" ||
    worker.pendingInput ||
    worker.pendingPermissions ||
    worker.pendingForms ||
    worker.observationUnstable ||
    workerHasBackgroundWork(worker)
  )
    return
  if (
    assignedSubmissionInput(
      { inputID: turn.inputID, restartInputs: turn.restartInputs ?? [] },
      assigned,
      acceptsSteering,
    )
  )
    return turn.inputID
}

export function submissionReply(failure?: string) {
  return failure
    ? {
        status: "failed" as const,
        feedback: failure,
        next: "Fix the failure and call this tool again in this turn.",
      }
    : { status: "passed" as const, next: "Checks passed. End this turn to hand off the task." }
}

export function completionTool(agent: string): CompletionTool {
  switch (agent) {
    case "lazers-implementor":
      return "lz-complete-implementation"
    case "auditor":
      return "lz-complete-audit"
    case "lazers-verifier":
      return "lz-complete-verification"
    case "architect":
      return "lz-complete-architect-task"
    default:
      return "lz-complete-task"
  }
}

export function completionAssignment(store: RunnerStore, sessionID: string) {
  const id = store.read(
    (db) =>
      db
        .query<{ operation_id: string }, [string]>(
          "SELECT operation_id FROM runner_task_phases WHERE session_id=? AND phase IN ('assigned','implementation') LIMIT 1",
        )
        .get(sessionID)?.operation_id,
  )
  return id ? store.attempt(id) : undefined
}

export type CheckedSubmission = {
  artifact: Awaited<ReturnType<typeof commitArtifact>>
  outcome: Record<string, unknown>
}

export function completionRow(db: Database, attempt: AttemptRow, input: string) {
  return db
    .query<{ state: string; assistant_id: string | null; verdict: string | null }, string[]>(
      "SELECT state,assistant_id,verdict FROM runner_task_results WHERE attempt_id=? AND assignment_id=? AND input_id=?",
    )
    .get(attempt.id, attempt.message_id, input)
}

export function checkingInput(db: Database, attempt: AttemptRow) {
  return db
    .query<{ input_id: string }, string[]>(
      "SELECT input_id FROM runner_task_results WHERE attempt_id=? AND assignment_id=? AND state='checking'",
    )
    .get(attempt.id, attempt.message_id)?.input_id
}

/** Return control to the same foreground tool. The worker keeps its input and capacity slot. */
export function finishSubmissionChecks(
  store: RunnerStore,
  db: Database,
  attempt: AttemptRow,
  verdict: string | CheckedSubmission,
) {
  const input = checkingInput(db, attempt)
  if (
    !input ||
    store.node(attempt.plan_id, attempt.task_id)?.state !== "verifying" ||
    store.attempt(attempt.id)?.message_id !== attempt.message_id
  )
    return false
  db.query(
    `UPDATE runner_task_results SET state=lz_runner_transition('completion',state,?),verdict=?
    WHERE attempt_id=? AND assignment_id=? AND input_id=?`,
  ).run(
    typeof verdict === "string" ? "FAIL" : "PASS",
    JSON.stringify(verdict),
    attempt.id,
    attempt.message_id,
    input,
  )
  db.query(
    "UPDATE runner_attempts SET state=lz_runner_transition('attempt',state,'running') WHERE id=?",
  ).run(attempt.id)
  store.move(attempt.plan_id, attempt.task_id, "CHECK_FEEDBACK")
  return true
}

export function rejectCheckingSubmission(
  core: RuntimeCore,
  attempt: AttemptRow,
  fence: number,
  feedback: string,
) {
  return core.store.fencedAtomic(core.owner, fence, (db) =>
    finishSubmissionChecks(core.store, db, attempt, feedback),
  )
}

export async function awaitSubmissionChecks(
  store: RunnerStore,
  attempt: AttemptRow,
  inputID: string,
  assistantID: string,
  stopped: () => boolean,
  signal?: AbortSignal,
) {
  while (!stopped()) {
    const row = store.read((db) =>
      db
        .query<
          {
            assistant_id: string | null
            state: string
            feedback: string | null
            attempt_state: string
            message_id: string
            plan_state: string
            reason: string | null
          },
          string[]
        >(
          `SELECT r.assistant_id,r.state,CASE WHEN r.state='rejected' THEN r.verdict END AS feedback,
      a.state AS attempt_state,a.message_id,p.state AS plan_state,p.reason
      FROM runner_task_results r JOIN runner_attempts a ON a.id=r.attempt_id JOIN runner_plans p ON p.id=a.plan_id
      WHERE r.attempt_id=? AND r.assignment_id=? AND r.input_id=?`,
        )
        .get(attempt.id, attempt.message_id, inputID),
    )
    if (!row || row.assistant_id !== assistantID || row.message_id !== attempt.message_id)
      throw new Error("The submission was superseded")
    if (row.state === "submitted" || row.state === "complete") return submissionReply()
    if (row.state === "rejected") return submissionReply(JSON.parse(row.feedback!))
    if (
      !["preparing", "running", "verifying"].includes(row.attempt_state) ||
      row.plan_state !== "running"
    )
      throw new Error(row.reason ?? "The assignment is no longer running")
    // A different scheduler process can publish the verdict, including after a restart.
    await delay(150, undefined, { signal })
  }
  throw new Error("The runtime stopped while checking the submission")
}

/** Called inside the assignment transaction. A steering input has its own native turn. */
export function observeCompletion(
  db: Database,
  attempt: AttemptRow,
  input: string,
  fact: { type: "SUBMIT" | "CHECK"; result: string; assistantID: string } | { type: "SETTLE" },
) {
  const key = [attempt.id, attempt.message_id, input] as const
  const previous =
    db
      .query<{ state: string }, [string, string, string]>(
        "SELECT state FROM runner_task_results WHERE attempt_id=? AND assignment_id=? AND input_id=?",
      )
      .get(...key)?.state ?? "awaiting"
  if (previous === "complete" || (previous === "settled" && fact.type === "SETTLE")) return previous
  const state = lifecycleTransition("completion", previous, fact.type)
  db.query(
    `INSERT INTO runner_task_results(attempt_id,assignment_id,input_id,state,result,assistant_id)
    VALUES(?,?,?,?,?,?) ON CONFLICT(attempt_id,assignment_id,input_id) DO UPDATE SET
    state=excluded.state,verdict=CASE WHEN excluded.state='checking' THEN NULL ELSE verdict END,result=coalesce(excluded.result,result),assistant_id=coalesce(excluded.assistant_id,assistant_id)`,
  ).run(
    ...key,
    state,
    fact.type !== "SETTLE" ? fact.result : null,
    fact.type !== "SETTLE" ? fact.assistantID : null,
  )
  return state
}

/** The pre-idle hook and restart reconciler compete for the same durable reminder. */
export function remindMissingResult(
  store: RunnerStore,
  capacity: DelegatedAgentCapacity,
  attempt: AttemptRow,
  reason: string,
) {
  const nextInput = messageID()
  store.atomic((db) => {
    const update = db
      .query(
        "UPDATE runner_attempts SET state=lz_runner_transition('attempt',state,'preparing'),message_id=? WHERE id=? AND state='running' AND message_id=?",
      )
      .run(nextInput, attempt.id, attempt.message_id)
    if (update.changes === 0) return
    capacity.requeueRunnerInTransaction(
      db,
      { planID: attempt.plan_id, taskID: attempt.task_id, attemptNumber: attempt.number },
      attempt.id,
    )
    store.record(attempt.plan_id, attempt.task_id, "ATTEMPT_RESUMED", {
      attemptID: attempt.id,
      previousMessageID: attempt.message_id,
      messageID: nextInput,
      reason,
      kind: "missing-result",
      usageRetained: true,
    })
  })
}

export function alreadyReminded(store: RunnerStore, attempt: AttemptRow) {
  return store.hasActivity(attempt.plan_id, attempt.task_id, {
    events: ["ATTEMPT_RESUMED"],
    payload: { attemptID: attempt.id, kind: "missing-result", messageID: attempt.message_id },
  })
}

export function missingResultReason(tool: string) {
  return `Submit the missing task result using ${tool}, including selfEvaluation and evidence, then end the turn.`
}

/** Administrative check paths may reuse completed work once the assigned turn has handed it back. */
export function requireTaskResult(store: RunnerStore, attempt: AttemptRow) {
  const tool = JSON.parse(attempt.policy).completionTool
  if (
    tool &&
    !store.read((db) =>
      db
        .query(
          "SELECT 1 FROM runner_task_results WHERE attempt_id=? AND assignment_id=? AND state='complete' LIMIT 1",
        )
        .get(attempt.id, attempt.message_id),
    )
  )
    throw new Error(
      `Resume the task to submit ${tool} and settle its assigned native turn before accepting its work`,
    )
}
