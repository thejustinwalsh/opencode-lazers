import { currentAgentID } from "../agents/names.ts"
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
import {
  advanceRoutedCompletion,
  type RoutedCompletionRow,
  type RoutedCompletionEvent,
} from "./routed-completion.ts"
import {
  completionCallReply,
  recordCompletionReply,
  type CompletionInvocation,
} from "./completion-replay.ts"
import { recordCompletionTransition, completionActorID } from "./completion-transition.ts"
import { rebindCommitHandoff, updateCommitHandoff } from "./commit-handoff-store.ts"
import { type CompletionJevRole } from "./completion-jev.ts"
import { selfEvaluationPrompt, SelfEvaluationPacket } from "./completion-packet.ts"
import { planWaitOf } from "./plan-machine.ts"

const text = z.string().trim().min(1)
const evidence = z.array(text).min(1)
const commitPath = z.string().min(1).max(1000)
const workResult = z.strictObject({
  summary: text,
  selfEvaluation: z.union([text, SelfEvaluationPacket]).optional(),
  evidence,
  /** The message used when the runtime commits the selected candidate. */
  commitMessage: z.string().trim().min(1).optional(),
  /** Explicitly selected paths. Omitted paths must be accounted for separately. */
  commitPaths: z.array(commitPath).optional(),
  /** Workspace paths intentionally retained for a later role. */
  leaveUncommittedPaths: z.array(commitPath).optional(),
  stagingPolicy: z.literal("worktree").optional(),
})
const packetResult = z.strictObject({ selfEvaluation: SelfEvaluationPacket })
export const TASK_COMPLETION_TOOL = "lz-complete-task"
const findings = z
  .array(text)
  .describe("Findings from an assigned audit. Use [] for a clean audit.")
const observations = evidence.describe("Observations from an assigned verification.")
const decision = text.describe("Decision on an assigned Architect task.")
export const TaskCompletionInput = z.union([
  workResult.extend({
    findings: findings.optional(),
    observations: observations.optional(),
    decision: decision.optional(),
  }),
  packetResult,
])
export const completionContracts = {
  implementation: z.union([workResult, packetResult]),
  audit: z.union([workResult.extend({ findings }), packetResult]),
  verification: z.union([workResult.extend({ observations }), packetResult]),
  architectTask: z.union([workResult.extend({ decision }), packetResult]),
  projectAgent: z.union([workResult, packetResult]),
} satisfies Partial<Record<CompletionJevRole, z.ZodType>>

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

export function submissionReply(
  failure?: string,
  route?: Pick<RoutedCompletionRow, "route_state" | "failure_count" | "failure_limit">,
) {
  if (route?.route_state === "awaiting_packet")
    return {
      status: "need-self-eval-packet" as const,
      failures: route.failure_count,
      ...(failure ? { feedback: failure } : {}),
      next: "Submit your self-evaluation packet through this same tool. Do not end the turn.",
    }
  if (route?.route_state === "failed")
    return {
      status: "failed" as const,
      failures: route.failure_count,
      feedback: failure,
      next: "The mechanical failure limit was reached. End this turn.",
    }
  if (route?.route_state === "passed")
    return {
      status: "passed" as const,
      failures: route.failure_count,
      ...(failure ? { feedback: failure } : {}),
      next: "The result was accepted. End this turn to hand off the task.",
    }
  return failure
    ? {
        status: "failed" as const,
        feedback: failure,
        next: "Fix the failure and call this tool again in this turn.",
      }
    : { status: "passed" as const, next: "Checks passed. End this turn to hand off the task." }
}

/** The bound agent determines the evidence contract and the Jev question. */
export function completionRole(agent: string): keyof typeof completionContracts {
  switch (currentAgentID(agent)) {
    case "implementor":
      return "implementation"
    case "auditor":
      return "audit"
    case "verifier":
      return "verification"
    case "architect":
      return "architectTask"
    default:
      return "projectAgent"
  }
}

export function completionAssignment(store: RunnerStore, sessionID: string) {
  const id = store.read(
    (db) =>
      db
        .query<{ operation_id: string }, [string]>(
          "SELECT operation_id FROM runner_task_phases WHERE session_id=? AND phase IN ('assigned','implementation','checks') LIMIT 1",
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
    .query<
      {
        state: string
        assistant_id: string | null
        call_id: string | null
        result: string | null
        verdict: string | null
        route_state: RoutedCompletionRow["route_state"]
        failure_count: number
        failure_limit: number
        packet: string | null
        jev_feedback: string | null
        jev_score: number | null
      },
      string[]
    >(
      "SELECT state,assistant_id,call_id,result,verdict,route_state,failure_count,failure_limit,packet,jev_feedback,jev_score FROM runner_task_results WHERE attempt_id=? AND assignment_id=? AND input_id=?",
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

export function stagedCompletion(attempt: Pick<AttemptRow, "policy">) {
  const value = JSON.parse(attempt.policy).completionFailureLimit
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** The cap every completion route gets, including legacy policies that never carried one. */
export const DEFAULT_COMPLETION_FAILURE_LIMIT = 5

/**
 * Legacy (unstaged) rows carry no routed snapshot, and CHECK_FAILED is not a valid
 * machine event from awaiting_work. Count their check failures directly against the
 * same cap so a deterministic failure reaches the terminal route — and stops the
 * runtime — instead of feeding retryable feedback forever.
 */
export function countLegacyFailure(
  row: Pick<RoutedCompletionRow, "route_state" | "failure_count">,
  event: RoutedCompletionEvent["type"],
  limit: number,
) {
  if (event !== "CHECK_FAILED")
    return { routeState: row.route_state, failureCount: row.failure_count, failureLimit: limit }
  const failures = row.failure_count + 1
  return {
    routeState: failures >= limit ? ("failed" as const) : row.route_state,
    failureCount: failures,
    failureLimit: limit,
  }
}

export function rebindCompletionRoute(
  db: Database,
  attemptID: string,
  previousAssignmentID: string,
  assignmentID: string,
  previousInputID: string,
  inputID: string,
) {
  if (previousInputID === inputID && previousAssignmentID === assignmentID) return false
  const result = db
    .query(
      `INSERT OR IGNORE INTO runner_task_results
      (attempt_id,assignment_id,input_id,state,result,assistant_id,verdict,route_state,failure_count,failure_limit,packet,jev_feedback,jev_score)
      SELECT attempt_id,?, ?,state,result,NULL,verdict,route_state,failure_count,failure_limit,packet,jev_feedback,jev_score
      FROM runner_task_results WHERE attempt_id=? AND assignment_id=? AND input_id=?
        AND route_state NOT IN ('passed','failed')`,
    )
    .run(assignmentID, inputID, attemptID, previousAssignmentID, previousInputID)
  if (result.changes) {
    rebindCommitHandoff(
      db,
      { attemptID, assignmentID: previousAssignmentID, inputID: previousInputID },
      { attemptID, assignmentID, inputID },
    )
  }
  return result.changes > 0
}

/** Return control to the same foreground tool. The worker keeps its input and capacity slot. */
export function finishSubmissionChecks(
  store: RunnerStore,
  db: Database,
  attempt: AttemptRow,
  verdict: string | CheckedSubmission,
  interrupted = false,
) {
  const input = checkingInput(db, attempt)
  if (
    !input ||
    store.node(attempt.plan_id, attempt.task_id)?.state !== "verifying" ||
    store.attempt(attempt.id)?.message_id !== attempt.message_id
  )
    return false
  const stagedLimit = stagedCompletion(attempt)
  const limit = stagedLimit ?? DEFAULT_COMPLETION_FAILURE_LIMIT
  const current = completionRow(db, attempt, input)
  const failure = typeof verdict === "string"
  if (!failure && JSON.parse(attempt.policy).commitHandoff === true) {
    const saved = updateCommitHandoff(
      db,
      { attemptID: attempt.id, assignmentID: attempt.message_id, inputID: input },
      { checkedCommit: verdict.artifact.commit },
    )
    if (!saved) throw new Error("The checked task has no selected commit")
  }
  const event = interrupted ? "CHECK_INTERRUPTED" : failure ? "CHECK_FAILED" : "CHECK_PASSED"
  const transition =
    limit && current
      ? stagedLimit
        ? advanceRoutedCompletion(current, { type: event })
        : countLegacyFailure(current, event, limit)
      : undefined
  if (transition)
    recordCompletionTransition(
      store,
      attempt.plan_id,
      [attempt.task_id],
      completionActorID(attempt.id, input),
      event,
      transition,
    )
  db.query(
    `UPDATE runner_task_results SET state=lz_runner_transition('completion',state,?),
      route_state=coalesce(?,route_state),
      failure_count=?,failure_limit=coalesce(failure_limit,?),verdict=?
    WHERE attempt_id=? AND assignment_id=? AND input_id=?`,
  ).run(
    failure ? "FAIL" : "PASS",
    transition?.routeState ?? null,
    transition?.failureCount ?? current?.failure_count ?? 0,
    limit ?? 5,
    JSON.stringify(verdict),
    attempt.id,
    attempt.message_id,
    input,
  )
  db.query(
    "UPDATE runner_attempts SET state=lz_runner_transition('attempt',state,'running') WHERE id=?",
  ).run(attempt.id)
  if (current?.assistant_id && current.call_id) {
    const route = transition && {
      route_state: transition.routeState,
      failure_count: transition.failureCount,
      failure_limit: transition.failureLimit,
    }
    const reply = submissionReply(typeof verdict === "string" ? verdict : undefined, route)
    recordCompletionReply(
      db,
      {
        operationID: attempt.id,
        inputID: input,
        assistantID: current.assistant_id,
        callID: current.call_id,
      },
      route?.route_state === "awaiting_packet" && typeof verdict !== "string"
        ? {
            ...reply,
            checks: verdict.outcome.evidence,
            next: selfEvaluationPrompt(),
          }
        : reply,
    )
  }
  store.move(attempt.plan_id, attempt.task_id, "CHECK_FEEDBACK")
  return true
}

export function rejectCheckingSubmission(
  core: RuntimeCore,
  attempt: AttemptRow,
  fence: number,
  feedback: string,
  interrupted = false,
) {
  return core.store.fencedAtomic(core.owner, fence, (db) =>
    finishSubmissionChecks(core.store, db, attempt, feedback, interrupted),
  )
}

export async function awaitSubmissionChecks(
  store: RunnerStore,
  attempt: AttemptRow,
  inputID: string,
  assistantID: string,
  stopped: () => boolean,
  callKey?: CompletionInvocation,
  signal?: AbortSignal,
) {
  while (true) {
    // A reply committed for this exact tool invocation is authoritative, even if the
    // worker or plan was stopped after the check finished.
    const replay = callKey && store.read((db) => completionCallReply(db, callKey))
    if (replay) return replay
    if (stopped()) throw new Error("The runtime stopped while checking the submission")
    const row = store.read((db) =>
      db
        .query<
          {
            assistant_id: string | null
            call_id: string | null
            state: string
            feedback: string | null
            route_state: RoutedCompletionRow["route_state"] | null
            failure_count: number
            failure_limit: number
            attempt_state: string
            message_id: string
            plan_state: string
            reason: string | null
            wait_context: string | null
          },
          string[]
        >(
          `SELECT r.assistant_id,r.call_id,r.state,CASE WHEN r.state='rejected' THEN r.verdict END AS feedback,
      r.route_state,r.failure_count,r.failure_limit,
      a.state AS attempt_state,a.message_id,p.state AS plan_state,p.reason,p.wait_context
      FROM runner_task_results r JOIN runner_attempts a ON a.id=r.attempt_id JOIN runner_plans p ON p.id=a.plan_id
      WHERE r.attempt_id=? AND r.assignment_id=? AND r.input_id=?`,
        )
        .get(attempt.id, attempt.message_id, inputID),
    )
    if (!row || row.assistant_id !== assistantID || row.message_id !== attempt.message_id) {
      const committed = callKey && store.read((db) => completionCallReply(db, callKey))
      if (committed) return committed
      throw new Error("The submission was superseded")
    }
    if (callKey && row.call_id && row.call_id !== callKey.callID) {
      const committed = store.read((db) => completionCallReply(db, callKey))
      if (committed) return committed
      throw new Error("The submission was superseded")
    }
    const route = row.route_state
      ? {
          route_state: row.route_state,
          failure_count: row.failure_count,
          failure_limit: row.failure_limit,
        }
      : undefined
    // Keep terminal row fallbacks for older receipts that predate per-invocation replies.
    // Re-read first because the exact tool reply can commit after the initial replay read.
    if (row.state === "submitted" || row.state === "complete" || row.state === "rejected") {
      const committed = callKey && store.read((db) => completionCallReply(db, callKey))
      if (committed) return committed
      return row.state === "rejected"
        ? submissionReply(JSON.parse(row.feedback!), route)
        : submissionReply(undefined, route)
    }
    const backgroundWait = planWaitOf(row.wait_context)
    if (
      row.plan_state === "blocked" &&
      backgroundWait?.kind === "worker-background" &&
      backgroundWait.attemptID === attempt.id &&
      ["preparing", "running", "verifying"].includes(row.attempt_state)
    ) {
      await delay(150, undefined, { signal })
      continue
    }
    if (
      row.plan_state !== "running" ||
      !["preparing", "running", "verifying"].includes(row.attempt_state)
    )
      throw new Error(row.reason ?? "The assignment is no longer running")
    // A different scheduler process can publish the verdict, including after a restart.
    await delay(150, undefined, { signal })
  }
  throw new Error("The runtime stopped while checking the submission")
}

/** Called inside the assignment transaction. A steering input has its own native turn. */
export function observeCompletion(
  store: RunnerStore,
  db: Database,
  attempt: AttemptRow,
  input: string,
  fact:
    | { type: "SUBMIT" | "CHECK"; result: string; assistantID: string; callID?: string }
    | { type: "SETTLE" },
) {
  const key = [attempt.id, attempt.message_id, input] as const
  const limit = stagedCompletion(attempt)
  const persisted = completionRow(db, attempt, input)
  const previous = persisted?.state ?? "awaiting"
  if (previous === "complete" || (previous === "settled" && fact.type === "SETTLE")) return previous
  // The routed machine refuses events from its final states; legacy rows carry no
  // machine, so a re-submission against a terminal route is refused here instead.
  // Admitting one would re-arm the failure cap, or produce a row state the settlement
  // cannot consume: a check passing on a failed route leaves the lifecycle at
  // 'submitted' under a terminal route, which failAttempt cannot bind.
  if (!limit && fact.type === "CHECK") {
    const routeState = persisted?.route_state
    if (routeState === "failed" || routeState === "passed")
      throw new Error(
        "The mechanical failure limit was reached; the completion route is terminal. End this turn.",
      )
  }
  const state = lifecycleTransition("completion", previous, fact.type)
  db.query(
    `INSERT INTO runner_task_results(attempt_id,assignment_id,input_id,state,result,assistant_id,route_state,failure_limit)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(attempt_id,assignment_id,input_id) DO UPDATE SET
    state=excluded.state,verdict=CASE WHEN excluded.state='checking' THEN NULL ELSE verdict END,result=coalesce(excluded.result,result),assistant_id=coalesce(excluded.assistant_id,assistant_id)`,
  ).run(
    ...key,
    state,
    fact.type !== "SETTLE" ? fact.result : null,
    fact.type !== "SETTLE" ? fact.assistantID : null,
    "awaiting_work",
    limit ?? 5,
  )
  if (fact.type === "CHECK") {
    const transition = limit
      ? advanceRoutedCompletion(
          persisted ?? { route_state: "awaiting_work", failure_count: 0, failure_limit: limit },
          { type: "SUBMIT_WORK" },
        )
      : undefined
    if (transition)
      recordCompletionTransition(
        store,
        attempt.plan_id,
        [attempt.task_id],
        completionActorID(attempt.id, input),
        "SUBMIT_WORK",
        transition,
      )
    const route = transition?.routeState ?? "awaiting_work"
    db.query(
      "UPDATE runner_task_results SET route_state=?,call_id=?,packet=NULL,jev_feedback=NULL,jev_score=NULL WHERE attempt_id=? AND assignment_id=? AND input_id=?",
    ).run(route, fact.callID ?? null, ...key)
  }
  return state
}

/** The pre-idle hook and restart reconciler compete for the same durable reminder. */
export function remindMissingResult(
  store: RunnerStore,
  capacity: DelegatedAgentCapacity,
  attempt: AttemptRow,
  reason: string,
  pendingInput?: string,
) {
  const nextInput = messageID()
  store.atomic((db) => {
    const update = db
      .query(
        "UPDATE runner_attempts SET state=lz_runner_transition('attempt',state,'preparing'),message_id=? WHERE id=? AND state='running' AND message_id=?",
      )
      .run(nextInput, attempt.id, attempt.message_id)
    if (update.changes === 0) return
    if (pendingInput)
      rebindCompletionRoute(db, attempt.id, attempt.message_id, nextInput, pendingInput, nextInput)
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

/** A reminder names the next action for the current route. */
export function missingResultReason(stage?: RoutedCompletionRow["route_state"]) {
  if (stage === "awaiting_packet" || stage === "judging")
    return `Use ${TASK_COMPLETION_TOOL} to submit your self-evaluation packet for the checked work. Follow its feedback and end when instructed.`
  if (stage)
    return `Submit the work summary and evidence through ${TASK_COMPLETION_TOOL}, then follow the tool's next instruction.`
  return `Submit the missing task result using ${TASK_COMPLETION_TOOL}, including selfEvaluation and evidence, then end the turn.`
}

export function outstandingResult(
  db: Database,
  attempt: AttemptRow,
  input: string,
  restartInputs: readonly string[] = [],
) {
  const current = completionRow(db, attempt, input)
  if (current) return { input, row: current }
  // Native restart notices explicitly name the inputs they replaced. Preserve the
  // nearest durable receipt so the caller can settle or replay it before creating
  // a new route for genuinely changed work.
  for (const previous of restartInputs) {
    const row = completionRow(db, attempt, previous)
    if (row) return { input: previous, row }
  }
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
      `Resume the task to submit ${TASK_COMPLETION_TOOL} and settle its assigned native turn before accepting its work`,
    )
}
