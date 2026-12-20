import { Database } from "bun:sqlite"
import type { createInspector } from "@statelyai/inspect"
import {
  completionActorID,
  integrationActorID,
  integrationCompletionActorID,
  inspectionContext,
  inspectionMachineConfig,
  legacyCompletionActorID,
  taskPhaseActorID,
  type CompletionInspection,
} from "./xstate-inspector.ts"

type Inspector = ReturnType<typeof createInspector>
type WatchOptions = {
  onSnapshot?: (targets: DurableTarget[]) => void
  onError?: (error: unknown) => void
}

type DurableTarget = {
  id: string
  kind: "completion" | "legacy-completion" | "integration" | "task-phase"
  value: string
  context: Record<string, string | number | null>
}

/** Read one durable task and observe its recorded transitions without running an actor. */
export function openTaskInspection(
  databasePath: string,
  requestedTaskID: string,
  project?: string,
) {
  const database = new Database(databasePath, { readonly: true })
  try {
    const resolvedTaskID: string = (() => {
      const direct = database
        .query<{ id: string }, [string, string | null, string | null]>(
          "SELECT id FROM tasks WHERE id=? AND (? IS NULL OR project_directory=?) LIMIT 1",
        )
        .get(requestedTaskID, project ?? null, project ?? null)
      if (direct) return direct.id
      try {
        const references = database
          .query<{ task_id: string }, (string | null)[]>(
            `SELECT DISTINCT task_id FROM task_references WHERE reference=?
             AND (? IS NULL OR project_directory=?) ORDER BY task_id LIMIT 2`,
          )
          .all(requestedTaskID, project ?? null, project ?? null)
        const unique = [...new Set(references.map((row) => row.task_id))]
        if (unique.length === 1) return unique[0] ?? requestedTaskID
        if (unique.length > 1)
          throw new Error(
            `Task reference ${requestedTaskID} resolves to multiple projects; pass --project`,
          )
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
               WHERE a.task_id=? AND json_extract(a.policy,'$.completionFailureLimit') IS NOT NULL ORDER BY r.rowid DESC LIMIT 1`,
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

    const readTargets = (): DurableTarget[] => {
      const targets: DurableTarget[] = []
      let phaseOperationID: string | null = null
      const completion = readRoutedCompletion()
      if (completion)
        targets.push({
          id: completionActorID(completion.attemptID, completion.inputID),
          kind: "completion",
          value: completion.routeState,
          context: inspectionContext(completion),
        })
      else {
        const legacy = readLegacyCompletion()
        if (legacy)
          targets.push({
            id: legacyCompletionActorID(legacy.attemptID, legacy.inputID),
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
          .query<
            { phase: string; operation_id: string | null; session_id: string | null },
            [string]
          >("SELECT phase,operation_id,session_id FROM runner_task_phases WHERE task_id=?")
          .get(resolvedTaskID)
        if (phase)
          targets.push({
            id: taskPhaseActorID(resolvedTaskID),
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
        const taskIDsJSON = reviewColumns.has("task_ids_json")
          ? "task_ids_json AS task_ids_json"
          : "NULL AS task_ids_json"
        const scopePredicate = reviewColumns.has("task_ids_json")
          ? "task_id=? OR EXISTS (SELECT 1 FROM json_each(task_ids_json) WHERE value=?) OR id=?"
          : "task_id=? OR id=?"
        const review = database
          .query<
            {
              id: string
              round: number
              state: string
              session_id: string | null
              completion_state: string
              completion_failure_count: number
              completion_failure_limit: number
              task_id: string | null
              task_ids_json: string | null
              completion_json: string | null
            },
            (string | null)[]
          >(
            `SELECT id,round,state,session_id,task_id,${taskIDsJSON},
              ${completionJSON},${completionState},${completionFailures},${completionLimit}
             FROM runner_integration_reviews
             WHERE ${scopePredicate}
             ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(
            ...(reviewColumns.has("task_ids_json")
              ? [resolvedTaskID, resolvedTaskID, phaseOperationID]
              : [resolvedTaskID, phaseOperationID]),
          )
        const persistedCompletion = (() => {
          if (!review?.completion_json) return null
          try {
            const value: unknown = JSON.parse(review.completion_json)
            return value && typeof value === "object" ? (value as Record<string, unknown>) : null
          } catch {
            return null
          }
        })()
        const routeState =
          typeof persistedCompletion?.routeState === "string"
            ? persistedCompletion.routeState
            : (review?.completion_state ?? null)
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
            id: integrationActorID(review.id),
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
        if (review && routeState)
          targets.push({
            id: integrationCompletionActorID(review.id, review.round),
            kind: "completion",
            value: routeState,
            context: {
              reviewID: review.id,
              taskID: review.task_id,
              sessionID: review.session_id,
              failures: failureCount,
              failureLimit,
            },
          })
      } catch {
        // The integration-review table is introduced after the base task runtime.
      }
      return targets
    }

    type CompletionTransitionRecord = {
      actorID: string
      eventType: string
      taskIDs: string[]
      routeState: CompletionInspection["routeState"]
      failureCount: number
      failureLimit: number
    }

    const completionStates = new Set<CompletionInspection["routeState"]>([
      "awaiting_work",
      "checking",
      "awaiting_packet",
      "judging",
      "passed",
      "failed",
    ])

    const decodeCompletionTransition = (
      payload: string,
    ): CompletionTransitionRecord | undefined => {
      try {
        const value: unknown = JSON.parse(payload)
        if (!value || typeof value !== "object") return undefined
        const actorID = Reflect.get(value, "actorID")
        const eventType = Reflect.get(value, "eventType")
        const taskIDs = Reflect.get(value, "taskIDs")
        const routeState = Reflect.get(value, "routeState")
        const failureCount = Reflect.get(value, "failureCount")
        const failureLimit = Reflect.get(value, "failureLimit")
        if (
          typeof actorID !== "string" ||
          typeof eventType !== "string" ||
          !Array.isArray(taskIDs) ||
          !taskIDs.every((taskID) => typeof taskID === "string") ||
          typeof routeState !== "string" ||
          !completionStates.has(routeState as CompletionInspection["routeState"]) ||
          !Number.isSafeInteger(failureCount) ||
          !Number.isSafeInteger(failureLimit)
        )
          return undefined
        return {
          actorID,
          eventType,
          taskIDs,
          routeState: routeState as CompletionInspection["routeState"],
          failureCount,
          failureLimit,
        }
      } catch {
        return undefined
      }
    }

    const readTransitionRows = (after: number) => {
      try {
        return database
          .query<{ id: number; event: string; payload: string }, [string, number]>(
            "SELECT id,event,CASE WHEN event='ROUTED_COMPLETION_TRANSITION' THEN payload END AS payload FROM runner_transitions WHERE task_id=? AND id>? ORDER BY id LIMIT 500",
          )
          .all(resolvedTaskID, after)
      } catch {
        return []
      }
    }

    const taskExists = (() => {
      try {
        return Boolean(
          database
            .query("SELECT 1 FROM tasks WHERE id=? AND (? IS NULL OR project_directory=?) LIMIT 1")
            .get(resolvedTaskID, project ?? null, project ?? null),
        )
      } catch {
        return false
      }
    })()
    if (!taskExists) throw new Error(`No durable runtime state exists for task ${requestedTaskID}`)
    let stopCurrent: (() => void) | undefined
    function watch(inspector: Inspector, options: WatchOptions = {}) {
      if (stopCurrent) throw new Error("Task inspection is already watching")
      const actorIDs = new Set<string>()
      const targetStatus = (target: DurableTarget) =>
        (target.kind === "completion" &&
          (target.value === "passed" || target.value === "failed")) ||
        (target.kind === "integration" &&
          ["reported", "landed", "stopped", "rejected", "superseded"].includes(target.value))
          ? "done"
          : "active"
      const emitTargets = (targets: DurableTarget[], skipSnapshots = new Set<string>()) => {
        for (const target of targets) {
          if (!actorIDs.has(target.id)) {
            const snapshot = {
              status: targetStatus(target),
              value: target.value,
              context: target.context,
            } as const
            const config =
              target.kind === "legacy-completion" ? undefined : inspectionMachineConfig(target.kind)
            // Stately 0.7 reads logic.config from an actor-like object; its string-ID overload
            // otherwise ignores the supplied definition. This is a read-only persisted actor.
            const registration = config
              ? {
                  sessionId: target.id,
                  logic: { config },
                  send: () => undefined,
                  getSnapshot: () => snapshot,
                }
              : target.id
            inspector.actor(registration, snapshot)
            inspector.snapshot(target.id, snapshot)
            actorIDs.add(target.id)
          } else if (!skipSnapshots.has(target.id)) {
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
      options.onSnapshot?.(initialTargets)
      let previousTargetFingerprint = JSON.stringify(initialTargets)
      const tick = () => {
        const nextTargets = readTargets()
        const newTargets = nextTargets.filter((target) => !actorIDs.has(target.id))
        emitTargets(newTargets)
        const pairedSnapshots = new Set<string>()
        for (const transition of readTransitionRows(transitionCursor)) {
          if (transition.event === "ROUTED_COMPLETION_TRANSITION") {
            const routed = decodeCompletionTransition(transition.payload)
            if (routed && routed.taskIDs.includes(resolvedTaskID)) {
              const target = nextTargets.find((candidate) => candidate.id === routed.actorID) ?? {
                id: routed.actorID,
                kind: "completion" as const,
                value: routed.routeState,
                context: {
                  taskID: resolvedTaskID,
                  failures: routed.failureCount,
                  failureLimit: routed.failureLimit,
                },
              }
              if (!actorIDs.has(target.id)) emitTargets([target])
              inspector.event(target.id, { type: routed.eventType }, { source: "lazers-runtime" })
              inspector.snapshot(
                target.id,
                {
                  status: targetStatus({ ...target, value: routed.routeState }),
                  value: routed.routeState,
                  context: {
                    ...target.context,
                    failures: routed.failureCount,
                    failureLimit: routed.failureLimit,
                  },
                },
                { event: { type: routed.eventType } },
              )
              pairedSnapshots.add(target.id)
            }
          } else {
            const target =
              transition.event === "INTEGRATION_REVIEW"
                ? nextTargets.find((candidate) => candidate.kind === "integration")
                : nextTargets.find((candidate) => candidate.kind === "task-phase")
            if (target && actorIDs.has(target.id))
              inspector.event(target.id, { type: transition.event }, { source: "lazers-runtime" })
          }
          transitionCursor = transition.id
        }
        const nextTargetFingerprint = JSON.stringify(nextTargets)
        if (nextTargetFingerprint !== previousTargetFingerprint) {
          emitTargets(nextTargets, pairedSnapshots)
          options.onSnapshot?.(nextTargets)
        }
        previousTargetFingerprint = nextTargetFingerprint
      }
      const timer = setInterval(() => {
        try {
          tick()
        } catch (error) {
          stop()
          options.onError?.(error)
        }
      }, 250)
      const stop = () => {
        clearInterval(timer)
        if (stopCurrent === stop) stopCurrent = undefined
      }
      stopCurrent = stop
      return stop
    }
    return {
      taskID: resolvedTaskID,
      readTargets,
      watch,
      close() {
        stopCurrent?.()
        database.close()
      },
    }
  } catch (error) {
    database.close()
    throw error
  }
}
