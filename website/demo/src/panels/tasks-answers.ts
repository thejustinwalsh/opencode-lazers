import { taskStateSelectionLabel } from "../../../../src/tasks/state-selection.ts"
import type { TaskStateSelection } from "../../../../src/tasks/state-filter.ts"
import { T0 } from "../story.ts"
import { nativeDetail } from "../../../../src/tasks/native-detail.ts"
import {
  CurrentActivityOutput,
  GetOutput,
  Tasks,
  NativeTaskListOutput,
} from "../../../../src/tasks/contract.ts"
import type {
  TaskDetail,
  TaskSummary,
  CurrentTaskActivity,
} from "../../../../src/tasks/contract.ts"
import type { TaskState } from "../../../../src/runner/schema.ts"
import type { Read } from "../adapter.ts"
import { Streams } from "../../../../src/streams/contract.ts"
import { taskStreams } from "./tasks-streams.ts"

/**
 * Pure answers for the Tasks panel: a compact description of the tasks at one moment, expanded
 * into the exact contract shapes the real panel reads (its streams and `lazers.tasks`). No browser or Solid code, so the build script can validate it.
 */
export interface DemoTask {
  /** Reference number: 204 is LZ-204. */
  n: number
  title: string
  state: TaskState
  /** Plan the task belongs to. */
  plan: string
  objective?: string
  /** Reference numbers of prerequisite tasks. */
  after?: number[]
  /** Why a blocked task waits. */
  reason?: string
  /** Minutes ago the current attempt started; for running and verifying tasks. */
  startedMin?: number
  model?: { providerID: string; id: string; variant?: string }
  /** Tool calls the current attempt has made so far. */
  calls?: number
  files?: number
}
export interface TasksData {
  tasks: DemoTask[]
}

export const PROJECT = { canonical: "/workspace/lazers-demo", id: "demo-project" }
const SESSION = "ses-demo"
const CREATED = "2026-11-19T13:56:00.000Z"
const MIN = 60_000

/** RFC 4122 v4-shaped ids, stable per kind and number. */
const uid = (kind: number, n: number) =>
  `${kind.toString(16).padStart(8, "0")}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`
export const taskID = (n: number) => uid(1, n)
const attemptID = (n: number) => uid(2, n)
const planIDs = (data: TasksData) => {
  const titles = [...new Set(data.tasks.map((task) => task.plan))]
  return new Map(titles.map((title, index) => [title, uid(3, index + 1)]))
}
const ref = (n: number) => `LZ-${n}`
const nByAny = (id: string) => {
  const match = /^LZ-(\d+)$/.exec(id)
  return match ? Number(match[1]) : parseInt(id.slice(-12), 16)
}

const classification = {
  revision: 1,
  classification: { taxonomy: "task-kind/v1", primaryKind: "feature-implementation" },
  provenance: { kind: "embedded", sessionID: SESSION, createdAt: CREATED },
} as const

const openStates = new Set<TaskState>(["queued", "ready", "running", "verifying", "blocked"])
const filters: Record<string, (state: TaskState) => boolean> = {
  open: (s) => openStates.has(s),
  queued: (s) => s === "queued" || s === "ready",
  running: (s) => s === "running" || s === "verifying",
  blocked: (s) => s === "blocked",
  paused: () => false,
  completed: (s) => s === "accepted" || s === "incorporated",
  accepted: (s) => s === "accepted",
  integrated: (s) => s === "incorporated",
  failed: (s) => s === "failed" || s === "exhausted",
  cancelled: (s) => s === "cancelled",
  all: () => true,
}

function summary(data: TasksData, task: DemoTask, now: number): TaskSummary {
  const live = task.state === "running" || task.state === "verifying"
  return {
    taskID: taskID(task.n),
    reference: ref(task.n),
    revision: 1,
    status: task.state,
    recordedState: task.state,
    ...(live && task.startedMin !== undefined ? { startedAt: now - task.startedMin * MIN } : {}),
    reason: task.state === "blocked" ? (task.reason ?? null) : null,
    classification,
    title: task.title,
    objective: task.objective ?? task.title,
    createdAt: CREATED,
    sessionID: SESSION,
    matches: [],
  }
}

function proposal(task: DemoTask) {
  return {
    objective: task.objective ?? task.title,
    classification: { taxonomy: "task-kind/v1", primaryKind: "feature-implementation" },
    exclusions: ["Do not change the public settings format"],
    constraints: ["Keep the change inside the listed write scope"],
    assumptions: [],
    writeScope: ["src/**"],
    context: [{ reference: "README.md", revision: null }],
    acceptance: [
      {
        id: "behavior",
        assertion: `${task.title}: the behavior is covered by a test that fails without the change`,
        evidence: [{ kind: "verification", verificationID: "tests" }],
      },
      {
        id: "types",
        assertion: "The typecheck passes",
        evidence: [{ kind: "verification", verificationID: "check" }],
      },
    ],
    requirements: { capabilities: [], skills: [], risk: "low", policyReference: "AGENTS.md" },
    verification: [
      { id: "tests", command: "bun test", timeoutMs: 120_000 },
      { id: "check", command: "bun check", timeoutMs: 120_000 },
    ],
  } as const
}

function detail(data: TasksData, id: string, now = Date.now()): TaskDetail {
  const task = data.tasks.find((candidate) => candidate.n === nByAny(id))
  if (!task) return { status: "not_found" }
  const plans = planIDs(data)
  const live = task.state === "running" || task.state === "verifying"
  const started = now - (task.startedMin ?? 0) * MIN
  const calls = task.calls ?? 0
  return {
    status: "found",
    task: {
      schemaVersion: 1,
      id: taskID(task.n),
      revision: 1,
      status: "submitted",
      createdAt: CREATED,
      provenance: {
        projectID: PROJECT.id,
        projectDirectory: PROJECT.canonical,
        workspaceDirectory: PROJECT.canonical,
        sessionID: SESSION,
        startingRevision: { kind: "unborn" },
      },
      proposal: proposal(task) as never,
    },
    classification,
    classificationHistory: [classification],
    advice: null,
    reference: ref(task.n),
    recordedState: task.state,
    execution: {
      planID: plans.get(task.plan)!,
      taskID: taskID(task.n),
      state: task.state,
      version: 1,
      reason: task.state === "blocked" ? (task.reason ?? null) : null,
      waitingOn: (task.after ?? [])
        .filter((n) => data.tasks.find((t) => t.n === n && openStates.has(t.state)))
        .map(taskID),
    },
    attempts: live
      ? [
          {
            id: attemptID(task.n),
            number: 1,
            state: task.state,
            startedAt: started,
            artifact: null,
            tokenCount: calls * 5_200,
            toolCount: calls,
            ...(task.model ? { model: task.model } : {}),
            summary: {
              lastActivityAt: now - 20_000,
              ticks: Array.from({ length: calls }, (_, i) => ({
                at: started + ((i + 1) * (now - started)) / (calls + 1),
              })),
              ...(task.files ? { files: task.files } : {}),
            },
          },
        ]
      : [],
    activity: history(task, started),
  }
}

/** The runner events a task has recorded so far, oldest first, with their JSON payloads. */
function history(
  task: DemoTask,
  started: number,
): NonNullable<Extract<TaskDetail, { status: "found" }>["activity"]> {
  const steps: [string, Record<string, unknown>][] = [["READY", { reason: "prerequisites met" }]]
  const ran = task.state !== "queued" && task.state !== "ready" && task.state !== "blocked"
  if (task.state === "blocked") steps.push(["BLOCK", { reason: task.reason ?? "held" }])
  if (ran) {
    steps.push(["DISPATCH", { attempt: 1, model: task.model ?? null }])
    steps.push(["WORKER_STARTED", { session: `ses-worker-${task.n}` }])
  }
  if (["verifying", "accepted", "incorporated"].includes(task.state))
    steps.push(["VERIFY", { checks: ["bun run verify", "bun test"] }])
  if (["accepted", "incorporated"].includes(task.state))
    steps.push(["ACCEPT", { checks: "passed", files: task.files ?? 0 }])
  return steps.map(([event, payload], index) => ({
    id: task.n * 100 + index + 1,
    taskID: taskID(task.n),
    event,
    payload: JSON.stringify(payload),
    createdAt: started - (steps.length - index) * 30_000,
  }))
}

function currentActivity(data: TasksData, ids: string[]) {
  return {
    activities: ids.map((id): CurrentTaskActivity => {
      const task = data.tasks.find((candidate) => candidate.n === nByAny(id))
      const live = task?.state === "running" || task?.state === "verifying"
      return {
        taskID: id,
        ...(live ? { workerSessionID: `ses-worker-${task!.n}` } : {}),
        attemptID: live ? attemptID(task!.n) : null,
        foreground: live ? "active" : "unknown",
        unknownReason: live ? null : "no-current-attempt",
        recordedState: task?.state ?? null,
        waiting: task?.state === "blocked",
        holdReason: task?.state === "blocked" ? (task.reason ?? null) : null,
        pendingInput: live ? false : null,
        pendingPermissions: live ? 0 : null,
        pendingForms: live ? 0 : null,
        outcome: null,
        observedAt: Date.now(),
      }
    }),
  }
}

/** The open streams of the mounted panel, told to re-read when the story moves. */
let streams: ReturnType<typeof taskStreams> | undefined

export function rpc(data: () => TasksData) {
  // The detail and the rows' current activity read as streams.
  streams = taskStreams(data, PROJECT.canonical, {
    detail: (id) => detail(data(), id),
    currentActivity: (ids) => currentActivity(data(), ids),
  })
  return {
    [Streams.id]: streams,
    [Tasks.id]: {},
  } as Record<string, Record<string, (input: never) => unknown>>
}

/** Every distinct read this data answers, with the contract schema that must accept it. */
export function reads(data: TasksData): Read[] {
  const out: Read[] = [
    {
      label: "tasks.nativeList",
      schema: NativeTaskListOutput,
      value: nativeRead(data, "nativeList", {}),
    },
  ]
  for (const task of data.tasks)
    out.push({
      label: `tasks.nativeDetail ${ref(task.n)}`,
      schema: GetOutput,
      value: nativeRead(data, "nativeDetail", { taskID: ref(task.n) }),
    })
  out.push({
    label: "tasks.currentActivity (stream composition)",
    schema: CurrentActivityOutput,
    value: currentActivity(data, data.tasks.map((task) => taskID(task.n)).slice(0, 40)),
  })
  return out
}

/**
 * What the service publishes after a change: the `changed` event of every open stream, so the
 * list and counters re-read their window, and the tasks change feed, which the detail and the
 * rows' current activity follow.
 */
export function tasksChanged(emit: (type: string, data: unknown) => void) {
  for (const event of streams?.changes() ?? []) emit(`rpc.${Streams.id}.changed`, event)
  emit("rpc.lazers.tasks.changed", { projectDirectory: PROJECT.canonical, version: Date.now() })
}

/** Read-only browser playground RPCs, sharing the Solid stories' answer builders. */
export function nativeRead(
  data: TasksData,
  method: string,
  input: {
    taskID?: string
    states?: TaskStateSelection[]
    search?: string
    after?: string
    limit?: number
  },
  now = T0,
) {
  if (method === "nativeDetail") {
    const found = detail(data, input.taskID ?? "", now)
    if (found.status !== "found") return found
    const task = data.tasks.find((t) => taskID(t.n) === found.task.id)!
    return nativeDetail(
      found,
      {
        title: task.plan,
        priority: null,
        ordinal: data.tasks.filter((t) => t.plan === task.plan).indexOf(task),
      },
      now,
    )
  }
  if (method !== "nativeList") return
  const query = input.search?.trim().toLowerCase() ?? ""
  const candidates = data.tasks.filter((t) =>
    (ref(t.n) + " " + t.title).toLowerCase().includes(query),
  )
  const states: TaskStateSelection[] = input.states ?? ["open"]
  const matched = candidates.filter(
    (t) => !states.length || states.some((state) => filters[state]?.(t.state)),
  )
  const offset = Number(input.after ?? 0)
  const items = matched
    .slice(offset, offset + (input.limit ?? 25))
    .map((t) => summary(data, t, now))
  return {
    projectDirectory: PROJECT.canonical,
    stateLabel: taskStateSelectionLabel(states),
    items,
    count: matched.length,
    next: offset + items.length < matched.length ? String(offset + items.length) : null,
    stateCounts: Object.fromEntries(
      Object.entries(filters).map(([key, test]) => [
        key,
        candidates.filter((t) => test(t.state)).length,
      ]),
    ),
    serverTime: new Date(now).toISOString(),
  }
}
