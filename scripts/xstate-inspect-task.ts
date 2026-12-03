#!/usr/bin/env bun
/**
 * Inspect one durable routed completion in Stately Inspector.
 *
 *   bun scripts/xstate-inspect-task.ts --db <tasks.sqlite> --task <task-id>
 *   bun scripts/xstate-inspect-task.ts --db <tasks.sqlite> --task <task-id> --once
 *
 * Start the optional relay first with `bun scripts/xstate-inspector-server.ts`.
 */
import { Database } from "bun:sqlite"
import { createWebSocketInspector } from "@statelyai/inspect"
import { join } from "node:path"
import { homedir } from "node:os"
import {
  inspectionSnapshot,
  sanitizeInspectionContext,
  sanitizeInspectionEvent,
  inspectionContext,
  routedCompletionDefinition,
  type CompletionInspection,
} from "../src/runner/xstate-inspector.ts"

const argument = (name: string) => {
  const index = Bun.argv.indexOf(name)
  return index === -1 ? undefined : Bun.argv[index + 1]
}
const taskID = argument("--task")
const project = argument("--project")
const databasePath =
  argument("--db") ?? join(homedir(), ".local/share/opencode/plugins/lazers/tasks.sqlite")
const relayURL =
  argument("--relay-url") ?? process.env.LAZERS_STATALEY_RELAY ?? "ws://localhost:8080"
const once = Bun.argv.includes("--once")
if (!taskID)
  throw new Error("Usage: bun scripts/xstate-inspect-task.ts --db <tasks.sqlite> --task <task-id>")
const requestedTaskID = taskID

const database = new Database(databasePath, { readonly: true })
const resolvedTaskID: string = (() => {
  const direct = database
    .query<{ id: string }, [string]>("SELECT id FROM tasks WHERE id=? LIMIT 1")
    .get(requestedTaskID)
  if (direct) return direct.id
  try {
    const references = database
      .query<{ task_id: string }, (string | null)[]>(
        `SELECT task_id FROM task_references WHERE reference=?
         AND (? IS NULL OR project_directory=?) ORDER BY sequence`,
      )
      .all(requestedTaskID, project ?? null, project ?? null)
    const unique = [...new Set(references.map((row) => row.task_id))]
    if (unique.length === 1) return unique[0] ?? requestedTaskID
    if (unique.length > 1)
      throw new Error(`Task reference ${taskID} resolves to multiple projects; pass --project`)
  } catch (error) {
    if (error instanceof Error && error.message.includes("multiple projects")) throw error
  }
  return requestedTaskID
})()

const read = (): CompletionInspection | undefined =>
  database
    .query<CompletionInspection, [string]>(
      `SELECT a.task_id AS taskID,a.id AS attemptID,a.session_id AS sessionID,
        r.input_id AS inputID,r.route_state AS routeState,r.failure_count AS failureCount,
        r.failure_limit AS failureLimit
       FROM runner_task_results r JOIN runner_attempts a ON a.id=r.attempt_id
       WHERE a.task_id=? ORDER BY r.rowid DESC LIMIT 1`,
    )
    .get(resolvedTaskID) ?? undefined

type DurableTarget = {
  id: string
  kind: "completion" | "integration" | "task-phase"
  value: string
  context: Record<string, string | number | null>
}

const readTargets = (): DurableTarget[] => {
  const targets: DurableTarget[] = []
  const completion = read()
  if (completion)
    targets.push({
      id: `completion:${completion.attemptID}:${completion.inputID}`,
      kind: "completion",
      value: completion.routeState,
      context: inspectionContext(completion),
    })
  try {
    const phase = database
      .query<{ phase: string; operation_id: string | null; session_id: string | null }, [string]>(
        "SELECT phase,operation_id,session_id FROM runner_task_phases WHERE task_id=?",
      )
      .get(resolvedTaskID)
    if (phase)
      targets.push({
        id: `task-phase:${resolvedTaskID}`,
        kind: "task-phase",
        value: phase.phase,
        context: {
          taskID: resolvedTaskID,
          operationID: phase.operation_id,
          sessionID: phase.session_id,
        },
      })
  } catch {
    // Older databases have no task-phase table. The durable completion remains inspectable.
  }
  try {
    const review = database
      .query<
        {
          id: string
          state: string
          session_id: string | null
          completion_state: string
          completion_failure_count: number
          completion_failure_limit: number
          task_id: string | null
        },
        [string]
      >(
        `SELECT id,state,session_id,completion_state,completion_failure_count,
          completion_failure_limit,task_id FROM runner_integration_reviews
         WHERE task_id=? ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(resolvedTaskID)
    if (review)
      targets.push({
        id: `integration:${review.id}`,
        kind: "integration",
        value: review.completion_state,
        context: {
          reviewID: review.id,
          taskID: review.task_id,
          reviewState: review.state,
          sessionID: review.session_id,
          failures: review.completion_failure_count,
          failureLimit: review.completion_failure_limit,
        },
      })
  } catch {
    // The integration-review table is introduced after the base task runtime.
  }
  return targets
}

const readTransitionRows = (after: number) => {
  try {
    return database
      .query<{ id: number; event: string }, [string, number]>(
        "SELECT id,event FROM runner_transitions WHERE task_id=? AND id>? ORDER BY id",
      )
      .all(resolvedTaskID, after)
  } catch {
    return []
  }
}

const current = read()
if (!current && readTargets().length === 0)
  throw new Error(`No durable runtime state exists for task ${taskID}`)
if (once) {
  console.log(
    JSON.stringify({
      taskID: resolvedTaskID,
      targets: readTargets().map((target) => ({ ...target, context: target.context })),
    }),
  )
  database.close()
  process.exit(0)
}

const inspector = createWebSocketInspector({
  url: relayURL,
  sanitizeEvent: sanitizeInspectionEvent,
  sanitizeContext: sanitizeInspectionContext,
})
const actorIDs = new Set<string>()
const targetStatus = (target: DurableTarget) =>
  target.kind === "completion" && (target.value === "passed" || target.value === "failed")
    ? "done"
    : "active"
const emitTargets = (targets: DurableTarget[]) => {
  for (const target of targets) {
    if (!actorIDs.has(target.id)) {
      inspector.actor(
        target.id,
        {
          status: targetStatus(target),
          value: target.value,
          context: target.context,
        },
        {
          ...(target.kind === "completion" ? { definition: routedCompletionDefinition } : {}),
        },
      )
      actorIDs.add(target.id)
    } else {
      inspector.snapshot(target.id, {
        status: targetStatus(target),
        value: target.value,
        context: target.context,
      })
    }
  }
}
const initialTargets = readTargets()
emitTargets(initialTargets)
console.log(JSON.stringify({ taskID: resolvedTaskID, targets: initialTargets }))
let previousTargetFingerprint = JSON.stringify(initialTargets)
let transitionCursor =
  database
    .query<{ id: number }, []>("SELECT coalesce(max(id),0) AS id FROM runner_transitions")
    .get()?.id ?? 0
let previous = current
const timer = setInterval(() => {
  const nextTargets = readTargets()
  for (const transition of readTransitionRows(transitionCursor)) {
    inspector.event(
      `task-phase:${resolvedTaskID}`,
      { type: transition.event },
      { source: "lazers-runtime" },
    )
    transitionCursor = transition.id
  }
  const nextTargetFingerprint = JSON.stringify(nextTargets)
  if (nextTargetFingerprint !== previousTargetFingerprint) emitTargets(nextTargets)
  const next = read()
  if (
    next &&
    (!previous ||
      next.routeState !== previous.routeState ||
      next.failureCount !== previous.failureCount)
  )
    console.log(JSON.stringify(inspectionSnapshot(next)))
  if (nextTargetFingerprint !== previousTargetFingerprint)
    console.log(JSON.stringify({ taskID: resolvedTaskID, targets: nextTargets }))
  previousTargetFingerprint = nextTargetFingerprint
  previous = next
}, 250)

const stop = () => {
  clearInterval(timer)
  inspector.stop()
  database.close()
  process.exit(0)
}
process.once("SIGINT", stop)
process.once("SIGTERM", stop)
