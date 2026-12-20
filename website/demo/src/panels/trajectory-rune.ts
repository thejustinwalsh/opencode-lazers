import type { TrajectoryData } from "./trajectory-answers.ts"
import { nativeTrajectoryRows } from "./trajectory-streams.ts"
import { taskID } from "./trajectory-answers.ts"

export const panel = "trajectory"

/** Chapter state sent through the host's normal `props.demo` invalidation channel. */
export function frame(data: TrajectoryData, chapter: string, reset = false) {
  return {
    revision: data.version,
    reset,
    scope: chapter === "pick" ? "session" : "project",
    taskID: chapter === "pick" ? undefined : taskID(data.task.n),
    filter: chapter === "settle" ? "checks" : "all",
    timelineZoom: chapter === "inspect" ? 2 : 1,
    responses: {
      nativeList: fixture(data, "nativeList"),
      nativeDetail: fixture(data, "nativeDetail", { taskID: taskID(data.task.n) }),
      nativeTrajectory: fixture(data, "nativeTrajectory"),
    },
  }
}

function detail(data: TrajectoryData) {
  const id = taskID(data.task.n)
  return {
    status: "found",
    reference: `LZ-${data.task.n}`,
    recordedState: data.task.state,
    task: {
      id,
      schemaVersion: 1,
      createdAt: new Date(Date.UTC(2026, 10, 19, 13, 54)).toISOString(),
      provenance: {
        projectID: "demo-project",
        projectDirectory: "/workspace/lazers-demo",
        workspaceDirectory: "/workspace/lazers-demo",
        sessionID: "ses-demo",
        startingRevision: { kind: "unborn" },
      },
      proposal: {
        objective: data.task.objective,
        classification: { taxonomy: "task-kind/v1", primaryKind: "feature-implementation" },
        exclusions: [],
        constraints: [],
        assumptions: [],
        writeScope: ["src/**"],
        context: [],
        acceptance: [],
      },
    },
    execution: {
      planID: `plan-${data.task.plan.toLowerCase().replace(/\s+/g, "-")}`,
      taskID: id,
      state: data.task.state,
      version: 1,
      reason: null,
      waitingOn: [],
    },
    attempts: data.attempts.map((attempt) => ({
      id: `attempt-${attempt.number}`,
      number: attempt.number,
      state: attempt.state,
      startedAt: new Date(Date.UTC(2026, 10, 19, 13, 54 + attempt.start / 60)).getTime(),
      artifact: null,
      tokenCount: data.calls.filter((call) => call.attempt === attempt.number).length * 5200,
      toolCount: data.calls.filter((call) => call.attempt === attempt.number).length,
      model: attempt.model,
    })),
  }
}

/** Read-only fixture adapter for the production `task-trajectory.js` panel. */
export function fixture(data: TrajectoryData, method: string, input: Record<string, unknown> = {}) {
  if (method === "nativeList") {
    const items = [data.task, ...data.others].map((task) => ({
      taskID: taskID(task.n),
      reference: `LZ-${task.n}`,
      revision: 1,
      status: task.state,
      recordedState: task.state,
      title: task.title,
      objective: task.title,
      createdAt: new Date(Date.UTC(2026, 10, 19, 13, 54)).toISOString(),
      sessionID: task.n === data.task.n ? "ses-demo" : "ses-worker-other",
    }))
    return { projectDirectory: "/workspace/lazers-demo", items, count: items.length, next: null }
  }
  if (method === "nativeDetail") {
    if (input.taskID !== undefined && input.taskID !== taskID(data.task.n))
      return { status: "not_found", reason: "This offline story only records LZ-212." }
    return detail(data)
  }
  if (method === "nativeTrajectory") {
    const rows = nativeTrajectoryRows(data)
    const cursor = typeof input.cursor === "string" ? input.cursor : undefined
    const start = cursor ? Math.max(0, rows.findIndex((row) => row.id === cursor) + 1) : 0
    const page = rows.slice(start, start + 40)
    return {
      rows: page,
      total: rows.length,
      next: start + page.length < rows.length ? (page.at(-1)?.id ?? null) : null,
    }
  }
  return undefined
}
