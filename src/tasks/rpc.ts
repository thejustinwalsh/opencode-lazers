import { timedRpc } from "../diagnostics/stall-probe.ts"
import { ArchivedSessionError } from "../session-archived.ts"
import { FallowConfigRequiredError } from "../audit/fallow-refusal.ts"
import type { Plugin } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { Tool } from "@opencode/schema/tool"
import { Tasks } from "./contract.ts"
import {
  GetOutput,
  NativeTaskGetInput,
  NativeTaskListInput,
  NativeTaskListOutput,
  NativeTrajectoryOutput,
} from "./contract.ts"
import type { TaskRepository } from "../storage.ts"
import type { TaskRuntime } from "../runner/runtime.ts"
import type { HostSession } from "../runner/host.ts"
import { getTaskDetail, queryTaskPage } from "./stream-query.ts"
import { laneLayout } from "../details/lane.ts"
import { readTrajectoryWindow } from "../trajectory/tools.ts"
import { InspectTrajectoryInput } from "../trajectory/schema.ts"
import { attemptLane, taskStats } from "./stats.ts"
import { taskStateSelectionLabel } from "./state-selection.ts"
import { criterionLine } from "./criterion.ts"
import { taskHeading } from "./presentation.ts"
import { taskProgress } from "./task-progress.ts"
import { revisionPublishers } from "../database-events.ts"
import { TaskAdviceToolInput, recordTaskAdvice } from "./advice.ts"
import { tolerantJsonSchema } from "../legacy-fields.ts"
import { guardedWrite } from "./observed-revisions.ts"
import { resolveOperatorScope } from "../projects/operator-access.ts"
import { canonicalPath } from "../projects/scope.ts"

/**
 * The Tasks RPC: `start` (a write). Task detail is read through the `tasks.detail` family of
 * streams (`readTaskDetail`), by the Tasks and Models panels alike.
 */
export function registerTaskReads(
  ctx: Pick<Plugin.Context, "rpc" | "permission"> &
    Partial<Pick<Plugin.Context, "tool" | "session" | "location">>,
  repository: TaskRepository,
  runtime: TaskRuntime,
) {
  const reads = { repository }
  return Effect.gen(function* () {
    const readForSession = <T>(
      sessionID: string,
      action: "lz-query-tasks" | "lz-get-task" | "lz-inspect-trajectory",
      read: (actor: HostSession) => Promise<T>,
    ) =>
      Effect.tryPromise({
        try: async () => {
          const actor = await runtime.host.session(sessionID)
          if (!actor || actor.projectID !== runtime.projectID)
            throw new Error("Task reads require a live session in this project")
          // A fresh native tab may have no agent selection. Its authenticated user can browse
          // the project, while a session command still needs an observed agent and permission.
          if (actor.agent)
            await Effect.runPromise(
              ctx.permission.assert({
                sessionID: Session.ID.make(actor.id),
                agent: Agent.ID.make(actor.agent),
                action,
                resources: ["*"],
              }),
            )
          return read(actor)
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }).pipe(Effect.orDie)
    const rpc = yield* timedRpc(ctx.rpc).register(Tasks, {
      /** Bounded project task page for Native Rune; the query implementation is shared with tools. */
      nativeList: (input) => {
        const parsed = NativeTaskListInput.parse(input)
        return readForSession(parsed.sessionID, "lz-query-tasks", async (actor) => {
          const page = await queryTaskPage(repository, {
            limit: parsed.limit,
            includeCompleted: parsed.includeCompleted,
            search: parsed.search,
            ...(parsed.states
              ? { states: parsed.states }
              : parsed.state
                ? { state: parsed.state }
                : {}),
            ...(parsed.scope === "session" ? { sessionID: actor.id } : {}),
            ...(parsed.after ? { cursor: parsed.after } : {}),
          })
          return NativeTaskListOutput.parse({
            projectDirectory: page.projectDirectory,
            ...(parsed.states ? { stateLabel: taskStateSelectionLabel(parsed.states) } : {}),
            items: page.tasks.map((item) => ({
              ...item,
              title: taskHeading(item.objective).slice(0, 120) || item.title,
            })),
            next: page.nextCursor,
            ...(page.count !== undefined ? { count: page.count } : {}),
            ...(page.stateCounts !== undefined ? { stateCounts: page.stateCounts } : {}),
            serverTime: page.serverTime,
          })
        })
      },
      /** One task detail for Native Rune; the detail implementation is shared with tools. */
      nativeDetail: (input) => {
        const parsed = NativeTaskGetInput.parse(input)
        return readForSession(parsed.sessionID, "lz-get-task", async (actor) => {
          const detail = await getTaskDetail(repository, {
            taskID: parsed.taskID,
            ...(parsed.revision !== undefined ? { revision: parsed.revision } : {}),
            ...(parsed.classificationRevision !== undefined
              ? { classificationRevision: parsed.classificationRevision }
              : {}),
          })
          if (detail.status !== "found") return GetOutput.parse(detail)
          const state = detail.execution?.state ?? detail.recordedState ?? "submitted"
          const execution = detail.execution
          const plan = execution
            ? repository.read((db) =>
                db
                  .query<
                    { title: string | null; priority: number | null; ordinal: number | null },
                    [string, string, string]
                  >(
                    `SELECT p.title, p.priority, t.ordinal
             FROM task_schedule_plans p
             LEFT JOIN task_schedule t
               ON t.project_directory = p.project_directory AND t.plan_id = p.plan_id AND t.task_id = ?
             WHERE p.project_directory = ? AND p.plan_id = ?`,
                  )
                  .get(detail.task.id, repository.projectDirectory, execution.planID),
              )
            : null
          const attempt = detail.attempts?.at(-1)
          const now = Date.now()
          const lane = attemptLane(attempt, now)
          const progress = taskProgress({
            state: detail.recordedState ?? state,
            planState: detail.execution?.handoff?.planState,
            attemptState: attempt?.state,
            reason: detail.execution?.reason,
          })
          const output = GetOutput.parse({
            ...detail,
            nativeHeading: taskHeading(detail.task.proposal.objective),
            ...(plan && execution
              ? {
                  nativeMeta: [
                    plan.priority && plan.priority > 0 ? "Priority " + plan.priority : "",
                    plan.title || "Plan " + execution.planID.slice(0, 8),
                    plan.ordinal === null ? "" : "step " + (plan.ordinal + 1),
                  ]
                    .filter(Boolean)
                    .join(" · "),
                }
              : {}),
            nativeStats: taskStats({
              createdAt: Date.parse(detail.task.createdAt),
              attempt,
              now,
              working: state === "running" || state === "verifying",
            }),
            ...(lane
              ? {
                  nativeLane: {
                    originAt: lane.originAt,
                    count: lane.ticks.length,
                    segments: laneLayout(lane).map((segment) =>
                      segment.kind === "idle"
                        ? { kind: segment.kind, width: segment.width, label: segment.label }
                        : {
                            kind: segment.kind,
                            width: segment.width,
                            marks: segment.marks.map(({ left, failed, count, fromMs, toMs }) => ({
                              left,
                              failed,
                              count,
                              fromMs,
                              toMs,
                            })),
                          },
                    ),
                  },
                }
              : {}),
            nativeProgress: progress.current,
            nativeProgressTone: progress.tone,
            nativeCriteria: detail.task.proposal.acceptance.map(criterionLine),
            ...(actor.agent &&
            !actor.archived &&
            !detail.disposition &&
            (state === "submitted" || state === "queued" || state === "ready")
              ? { availableActions: ["start"] as const }
              : {}),
          })
          // The native RPC encoder rejects explicit undefined values in nested read projections.
          return JSON.parse(JSON.stringify(output)) as typeof output
        })
      },
      nativeTrajectory: (input) =>
        readForSession(input.sessionID, "lz-inspect-trajectory", async (actor) => {
          const report = await readTrajectoryWindow(
            repository.path,
            repository.projectDirectory,
            actor.id,
            InspectTrajectoryInput.parse({ taskID: input.taskID, cursor: input.cursor, limit: 40 }),
          )
          const { events, totalEvents, nextCursor } = report.trajectory
          return NativeTrajectoryOutput.parse({
            rows: events.map((event) => ({
              id: event.ref,
              at: event.at ?? null,
              kind: event.kind,
              event: event.event ?? null,
              tool: event.tool ?? null,
              status: event.status ?? event.to_state ?? null,
              sessionID: event.session_id ?? null,
              ...(event.attempt_id !== undefined ? { attemptID: event.attempt_id ?? null } : {}),
              ...(event.plan_id !== undefined ? { planID: event.plan_id ?? null } : {}),
              ...(event.from_state !== undefined ? { from: event.from_state ?? null } : {}),
              ...(event.to_state !== undefined ? { to: event.to_state ?? null } : {}),
              ...(event.title !== undefined ? { title: event.title ?? null } : {}),
              ...(event.route_provider || event.route_model
                ? {
                    route: [event.route_provider, event.route_model, event.route_variant]
                      .filter(Boolean)
                      .join("/"),
                  }
                : {}),
              ...(event.started_at !== undefined ? { startedAt: event.started_at ?? null } : {}),
              ...(event.ended_at !== undefined ? { endedAt: event.ended_at ?? null } : {}),
              ...(event.input_tokens !== undefined
                ? { inputTokens: event.input_tokens ?? null }
                : {}),
              ...(event.output_tokens !== undefined
                ? { outputTokens: event.output_tokens ?? null }
                : {}),
              ...(event.error_type !== undefined ? { errorType: event.error_type ?? null } : {}),
              ...(event.file_targets !== undefined
                ? { fileTargets: event.file_targets ?? null }
                : {}),
            })),
            total: totalEvents,
            next: nextCursor,
          })
        }),
      // This explicit operator method inherits the native server-client authentication boundary.
      // Session callers still use start below, with their unchanged native permission assertion.
      startOperator: (input) =>
        Effect.tryPromise({
          try: async (signal) => {
            const scope = resolveOperatorScope(repository, input.target)
            const checkout = scope.coverage.projects[0]?.checkouts.find(
              (candidate) => candidate.directory === input.target.directory,
            )
            if (
              !checkout?.loaded ||
              !ctx.location ||
              canonicalPath(ctx.location.directory) !== checkout.canonicalDirectory ||
              canonicalPath(repository.projectDirectory) !== checkout.canonicalDirectory
            )
              throw new Error("Start requires the registered, loaded task-owning checkout")
            return runtime.startTaskOperator(input, signal).catch((error: unknown) => {
              if (error instanceof FallowConfigRequiredError) return error.refusal
              throw error
            })
          },
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }).pipe(Effect.orDie),
      start: (input) =>
        Effect.tryPromise({
          try: async () => {
            const actor = await runtime.host.session(input.sessionID)
            if (!actor?.agent || actor.projectID !== runtime.projectID)
              throw new Error("Start requires a live session in this project")
            if (actor.archived) throw new ArchivedSessionError()
            await Effect.runPromise(
              ctx.permission.assert({
                sessionID: Session.ID.make(actor.id),
                agent: Agent.ID.make(actor.agent),
                action: "lz-start-task",
                resources: [input.taskID],
              }),
            )
            return runtime.startTask(input).catch((error: unknown) => {
              // The panel gets the typed refusal, not an exception string.
              if (error instanceof FallowConfigRequiredError) return error.refusal
              throw error
            })
          },
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }).pipe(Effect.orDie),
    })
    if (ctx.tool)
      yield* ctx.tool.transform((editor) => {
        editor.add({
          name: "lz-attach-task-advice",
          description:
            "Architect-only: attach findings and advice that help this worker's next action without changing its specification. Keep unrelated target edits in Architect continuity and the integration-review brief. Supply a requestID; advice attaches to the task's current specification and appends to its advice history. Read the task with lz-get-task first: a write on a view older than the current advice revision conflicts, writes nothing, and is retried with a new requestID after re-reading. Reuse requestID only for exact retries; changed content conflicts. Advice history is bounded and retained. Optional source/mini-skill references are links only and are never fetched.",
          input: tolerantJsonSchema(TaskAdviceToolInput),
          options: { codemode: true, permission: "lz-attach-task-advice" },
          execute: (input, context) =>
            ctx.permission
              .assert({
                sessionID: context.sessionID,
                agent: context.agent,
                action: "lz-attach-task-advice",
                resources: ["*"],
              })
              .pipe(
                Effect.flatMap(() =>
                  Effect.tryPromise({
                    try: async () => {
                      if (context.agent !== "architect")
                        throw new Tool.Error({
                          message: "Task advice attachment is restricted to Architect",
                        })
                      const parsed = TaskAdviceToolInput.parse(input)
                      const receipt = await reads.repository.retryBusy(() =>
                        guardedWrite(
                          reads.repository,
                          {
                            sessionID: context.sessionID,
                            taskID: parsed.taskID,
                            kind: "advice",
                            recordKey: "advice",
                          },
                          (expectedRevision) =>
                            recordTaskAdvice(
                              reads.repository,
                              { ...parsed, expectedRevision },
                              { sessionID: context.sessionID, agent: String(context.agent) },
                            ),
                        ),
                      )
                      return { content: JSON.stringify(receipt) }
                    },
                    catch: (error) =>
                      error instanceof Tool.Error
                        ? error
                        : new Tool.Error({
                            message: error instanceof Error ? error.message : String(error),
                          }),
                  }),
                ),
              ),
        })
      })
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        revisionPublishers.publishRevisions(
          reads.repository.path,
          JSON.stringify(["tasks.changed", reads.repository.projectDirectory]),
          {
            read: () => reads.repository.version(),
            emit: (version) =>
              Effect.runPromise(
                rpc.events.emit("changed", {
                  projectDirectory: reads.repository.projectDirectory,
                  version,
                }),
              ),
          },
        ),
      ),
      (close) => Effect.sync(close),
    )
  })
}
