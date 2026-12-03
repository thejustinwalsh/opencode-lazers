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
import { taskDatabasePath } from "../src/storage.ts"
import {
  sanitizeInspectionContext,
  sanitizeInspectionEvent,
  inspectionContext,
  integrationReviewDefinition,
  routedCompletionDefinition,
  taskPhaseDefinition,
  type CompletionInspection,
} from "../src/runner/xstate-inspector.ts"

const argument = (name: string) => {
  const index = Bun.argv.indexOf(name)
  return index === -1 ? undefined : Bun.argv[index + 1]
}
const taskID = argument("--task")
const project = argument("--project")
const databasePath = argument("--db") ?? taskDatabasePath()
const relayURL =
  argument("--relay-url") ??
  process.env.LAZERS_STATELY_RELAY ??
  process.env.LAZERS_STATALEY_RELAY ??
  "ws://localhost:8080"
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

const tableColumns = (table: string) => {
  try {
    return new Set(
      database
        .query<{ name: string }, []>(`PRAGMA table_info('${table.replaceAll("'", "''")}')`)
        .all()
        .map((row) => row.name),
    )
  } catch {
    return new Set<string>()
  }
}

const resultColumns = tableColumns("runner_task_results")
const hasRoutedCompletion = ["route_state", "failure_count", "failure_limit"].every((column) =>
  resultColumns.has(column),
)

const readRoutedCompletion = (): CompletionInspection | undefined => {
  if (!hasRoutedCompletion) return undefined
  try {
    return (
      database
        .query<CompletionInspection, [string]>(
          `SELECT a.task_id AS taskID,a.id AS attemptID,a.session_id AS sessionID,
            r.input_id AS inputID,r.route_state AS routeState,r.failure_count AS failureCount,
            r.failure_limit AS failureLimit
           FROM runner_task_results r JOIN runner_attempts a ON a.id=r.attempt_id
           WHERE a.task_id=? ORDER BY r.rowid DESC LIMIT 1`,
        )
        .get(resolvedTaskID) ?? undefined
    )
  } catch {
    return undefined
  }
}

type LegacyCompletion = {
  taskID: string
  attemptID: string
  sessionID: string
  inputID: string
  state: string
}

const readLegacyCompletion = (): LegacyCompletion | undefined => {
  if (!resultColumns.has("state")) return undefined
  try {
    return (
      database
        .query<LegacyCompletion, [string]>(
          `SELECT a.task_id AS taskID,a.id AS attemptID,a.session_id AS sessionID,
            r.input_id AS inputID,r.state AS state
           FROM runner_task_results r JOIN runner_attempts a ON a.id=r.attempt_id
           WHERE a.task_id=? ORDER BY r.rowid DESC LIMIT 1`,
        )
        .get(resolvedTaskID) ?? undefined
    )
  } catch {
    return undefined
  }
}

type DurableTarget = {
  id: string
  kind: "completion" | "legacy-completion" | "integration" | "task-phase"
  value: string
  context: Record<string, string | number | null>
}

const readTargets = (): DurableTarget[] => {
  const targets: DurableTarget[] = []
  let phaseOperationID: string | null = null
  const completion = readRoutedCompletion()
  if (completion)
    targets.push({
      id: `completion:${completion.attemptID}:${completion.inputID}`,
      kind: "completion",
      value: completion.routeState,
      context: inspectionContext(completion),
    })
  else {
    const legacy = readLegacyCompletion()
    if (legacy)
      targets.push({
        id: `legacy-completion:${legacy.attemptID}:${legacy.inputID}`,
        kind: "legacy-completion",
        value: legacy.state,
        context: {
          taskID: legacy.taskID,
          attemptID: legacy.attemptID,
          sessionID: legacy.sessionID,
          inputID: legacy.inputID,
          legacy: "true",
        },
      })
  }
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
    phaseOperationID = phase?.operation_id ?? null
  } catch {
    // Older databases have no task-phase table. The durable completion remains inspectable.
  }
  try {
    const reviewColumns = tableColumns("runner_integration_reviews")
    const completionJSON = reviewColumns.has("completion_json")
      ? "completion_json AS completion_json"
      : "NULL AS completion_json"
    const completionState = reviewColumns.has("completion_state")
      ? "completion_state AS completion_state"
      : "NULL AS completion_state"
    const completionFailures = reviewColumns.has("completion_failure_count")
      ? "completion_failure_count AS completion_failure_count"
      : "0 AS completion_failure_count"
    const completionLimit = reviewColumns.has("completion_failure_limit")
      ? "completion_failure_limit AS completion_failure_limit"
      : "5 AS completion_failure_limit"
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
          task_ids_json: string | null
          completion_json: string | null
        },
        []
      >(
        `SELECT id,state,session_id,task_id,task_ids_json,
          ${completionJSON},${completionState},${completionFailures},${completionLimit}
         FROM runner_integration_reviews ORDER BY updated_at DESC LIMIT 100`,
      )
      .all()
      .find((candidate) => {
        if (candidate.id === phaseOperationID || candidate.task_id === resolvedTaskID) return true
        if (typeof candidate.task_ids_json !== "string") return false
        try {
          return (JSON.parse(candidate.task_ids_json) as unknown[]).includes(resolvedTaskID)
        } catch {
          return candidate.task_ids_json.includes(`"${resolvedTaskID}"`)
        }
      })
    const persistedCompletion = (() => {
      if (!review?.completion_json) return null
      try {
        const value: unknown = JSON.parse(review.completion_json)
        return value && typeof value === "object"
          ? (value as Record<string, unknown>)
          : null
      } catch {
        return null
      }
    })()
    const routeState =
      typeof persistedCompletion?.routeState === "string"
        ? persistedCompletion.routeState
        : review?.completion_state ?? null
    const failureCount =
      typeof persistedCompletion?.failureCount === "number"
        ? persistedCompletion.failureCount
        : (review?.completion_failure_count ?? 0)
    const failureLimit =
      typeof persistedCompletion?.failureLimit === "number"
        ? persistedCompletion.failureLimit
        : (review?.completion_failure_limit ?? 5)
    if (review)
      targets.push({
        id: `integration:${review.id}`,
        kind: "integration",
        value: review.state,
        context: {
          reviewID: review.id,
          taskID: review.task_id,
          reviewState: review.state,
          sessionID: review.session_id,
          completionState: routeState,
          failures: failureCount,
          failureLimit,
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
        "SELECT id,event FROM runner_transitions WHERE task_id=? AND id>? ORDER BY id LIMIT 500",
      )
      .all(resolvedTaskID, after)
  } catch {
    return []
  }
}

const taskExists = (() => {
  try {
    return Boolean(database.query("SELECT 1 FROM tasks WHERE id=? LIMIT 1").get(resolvedTaskID))
  } catch {
    return false
  }
})()
if (!taskExists)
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
  (target.kind === "completion" && (target.value === "passed" || target.value === "failed")) ||
  (target.kind === "integration" &&
    ["reported", "landed", "stopped", "rejected", "superseded"].includes(target.value))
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
          ...(target.kind === "task-phase" ? { definition: taskPhaseDefinition } : {}),
          ...(target.kind === "integration" ? { definition: integrationReviewDefinition } : {}),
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
// Capture the watermark before reading the snapshot. Events committed during the snapshot read
// remain `id > transitionCursor` and are delivered on the first poll instead of being skipped.
let transitionCursor = (() => {
  try {
    return (
      database
        .query<{ id: number }, []>("SELECT coalesce(max(id),0) AS id FROM runner_transitions")
        .get()?.id ?? 0
    )
  } catch {
    return 0
  }
})()
const initialTargets = readTargets()
emitTargets(initialTargets)
console.log(JSON.stringify({ taskID: resolvedTaskID, targets: initialTargets }))
let previousTargetFingerprint = JSON.stringify(initialTargets)
const timer = setInterval(() => {
  const nextTargets = readTargets()
  emitTargets(nextTargets)
  for (const transition of readTransitionRows(transitionCursor)) {
    const actorID =
      transition.event === "INTEGRATION_REVIEW"
        ? nextTargets.find((target) => target.kind === "integration")?.id
        : nextTargets.find((target) => target.kind === "task-phase")?.id
    if (actorID && actorIDs.has(actorID))
      inspector.event(actorID, { type: transition.event }, { source: "lazers-runtime" })
    transitionCursor = transition.id
  }
  const nextTargetFingerprint = JSON.stringify(nextTargets)
  if (nextTargetFingerprint !== previousTargetFingerprint)
    console.log(JSON.stringify({ taskID: resolvedTaskID, targets: nextTargets }))
  previousTargetFingerprint = nextTargetFingerprint
}, 250)

const stop = () => {
  clearInterval(timer)
  inspector.stop()
  database.close()
  process.exit(0)
}
process.once("SIGINT", stop)
process.once("SIGTERM", stop)
