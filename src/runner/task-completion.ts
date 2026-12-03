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

/** Called inside the assignment transaction. A steering input has its own native turn. */
export function observeCompletion(
  db: Database,
  attempt: AttemptRow,
  input: string,
  fact: { type: "SUBMIT"; result: string; assistantID: string } | { type: "SETTLE" },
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
    state=excluded.state,result=coalesce(excluded.result,result),assistant_id=coalesce(excluded.assistant_id,assistant_id)`,
  ).run(
    ...key,
    state,
    fact.type === "SUBMIT" ? fact.result : null,
    fact.type === "SUBMIT" ? fact.assistantID : null,
  )
  return state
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
