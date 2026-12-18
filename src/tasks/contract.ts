import { FallowConfigRequired } from "../audit/fallow-refusal.ts"
import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import { TaskReferenceSchema, TaskSpecSchema, TaskSourcePlanSchema } from "../task.ts"
import {
  TaskState,
  DispatchPause,
  ExecutionPlanWait,
  MAX_EXECUTION_PLAN_WAIT_REFERENCES,
} from "../runner/schema.ts"
import { TaskDispositionRecord } from "../task-disposition.ts"
import { TaskClassificationRevision } from "../task-classification.ts"
import { TaskAdviceSnapshot } from "./advice.ts"
import { TaskStateFilter, TaskStateSelection } from "./state-filter.ts"
import { AttemptModel, AttemptSummary } from "./attempt-summary.ts"
import { ProjectRef } from "../projects/scope.ts"
import { OperatorTargetSchema } from "../projects/operator-contract.ts"
import { IntegrationReviewInspectionSchema } from "../runner/integration-review/inspection.ts"
import { TaskHandoffSchema } from "./handoff-contract.ts"

const QueryFields = {
  sort: z.enum(["recent", "schedule"]).default("recent"),
  search: z.string().max(200).default(""),
  scopePath: z.string().min(1).max(1_024).optional(),
  sessionID: z.string().min(1).max(200).optional(),
  limit: z.int().min(1).max(100).default(30),
  cursor: z.string().min(1).max(2_048).optional(),
  state: TaskStateFilter.optional(),
  states: z.array(TaskStateSelection).max(10).optional(),
  includeCompleted: z.boolean().default(false),
  includeRetired: z.boolean().default(false),
}
/** The query an agent tool offers: this project, optionally one session. Never all projects. */
export const AgentQueryInput = z.strictObject(QueryFields).superRefine((input, ctx) => {
  if (input.states !== undefined && input.state !== undefined)
    ctx.addIssue({ code: "custom", path: ["states"], message: "Choose state or states, not both" })
})
const GetFields = {
  taskID: z.union([z.uuid(), TaskReferenceSchema]),
  revision: z.int().positive().optional(),
  classificationRevision: z.int().nonnegative().optional(),
  sessionID: z.string().min(1).max(200).optional(),
}
/** The get an agent tool offers: a task of this project. Never another project. */
export const AgentGetInput = z.strictObject(GetFields)
export const GetInstructionsOutput = z.string()
/** A task that keeps consuming effort without landing; see `assessConcern`. */
const TaskConcern = z.strictObject({
  /** The one-line reason(s), e.g. "3 verification rounds; 92M tokens across 2 attempt(s)". */
  line: z.string(),
  reasons: z.array(z.string()),
  /** Totals across every attempt, so a person can judge the cost. */
  totals: z.strictObject({
    attempts: z.int().nonnegative(),
    verifyRounds: z.int().nonnegative(),
    attemptMs: z.number().nonnegative(),
    tokens: z.number().nonnegative(),
    toolCalls: z.int().nonnegative(),
    costUSD: z.number().nonnegative().nullable(),
  }),
})
export type TaskConcern = z.infer<typeof TaskConcern>

const TaskSummary = z.strictObject({
  taskID: z.uuid(),
  sourcePlan: TaskSourcePlanSchema.optional(),
  dispatchPause: DispatchPause.optional(),
  dispatchPausePlanID: z.uuid().optional(),
  // Read implementations resolve the persisted project-local reference before returning pages.
  reference: TaskReferenceSchema,
  revision: z.literal(1),
  status: z.union([z.literal("submitted"), TaskState]),
  /** Raw task-node lifecycle, distinct from a plan-level effective hold. */
  recordedState: TaskState.optional(),
  /** Plan prerequisites use typed plan identities, not the task IDs in waitingOn. */
  waitingOnPlans: z.array(ExecutionPlanWait).optional(),
  waitingOnPlansCount: z.int().nonnegative().optional(),
  waitingOnPlansComplete: z.boolean().optional(),
  /** Epoch ms the current attempt started; present only while the task is running or verifying. */
  startedAt: z.number().finite().optional(),
  /** Present only while the task is unsettled and its recorded facts trip a concern rule. */
  concern: TaskConcern.optional(),
  /** True while the task's latest attempt is the Architect finishing it (a takeover attempt). */
  takeover: z.literal(true).optional(),
  reason: z.string().nullable(),
  disposition: TaskDispositionRecord.optional(),
  classification: TaskClassificationRevision,
  title: z.string().max(120),
  objective: z.string().max(400),
  createdAt: z.iso.datetime(),
  sessionID: z.string(),
  matches: z.array(z.strictObject({ field: z.string(), snippet: z.string().max(240) })).max(4),
})
export type TaskSummary = z.infer<typeof TaskSummary>
/**
 * A page an agent tool returns: one window of the stored list. `count` and `stateCounts` are the
 * stored per-state counters, left out when a search, scope path, creating session or retired
 * tasks narrow the list; `nextCursor` is the id of the last task on the page while more follow.
 */
export const AgentQueryOutput = z.strictObject({
  projectDirectory: z.string(),
  count: z.int().nonnegative().optional(),
  /** Tasks per state filter for this project; first page only. */
  stateCounts: z.partialRecord(TaskStateFilter, z.int().nonnegative()).optional(),
  tasks: z.array(TaskSummary).max(100),
  nextCursor: z.string().nullable(),
  serverTime: z.iso.datetime(),
})
export type TaskPage = z.infer<typeof AgentQueryOutput>

/** The compact list request used by the Rune Tasks browser. */
export const NativeTaskListInput = z.strictObject({
  sessionID: z.string().min(1).max(200),
  after: z.string().min(1).max(2_048).optional(),
  limit: z.int().min(1).max(100).default(30),
  includeCompleted: z.boolean().default(false),
  scope: z.enum(["session", "project"]).default("project"),
  state: TaskStateFilter.optional(),
  states: QueryFields.states,
  search: QueryFields.search,
})
export type NativeTaskListInput = z.infer<typeof NativeTaskListInput>
export const NativeTaskListOutput = z.strictObject({
  stateLabel: z.string().optional(),
  projectDirectory: z.string(),
  items: z.array(TaskSummary).max(100),
  next: z.string().nullable(),
  count: z.int().nonnegative().optional(),
  stateCounts: z.partialRecord(TaskStateFilter, z.int().nonnegative()).optional(),
  serverTime: z.iso.datetime(),
})
export type NativeTaskListOutput = z.infer<typeof NativeTaskListOutput>
const Execution = z.strictObject({
  dispatchPause: DispatchPause.optional(),
  planID: z.uuid(),
  taskID: z.uuid(),
  state: TaskState,
  version: z.int().positive(),
  reason: z.string().nullable(),
  waitingOn: z.array(z.uuid()),
  waitingOnPlans: z.array(ExecutionPlanWait).max(MAX_EXECUTION_PLAN_WAIT_REFERENCES).optional(),
  waitingOnPlansCount: z.int().nonnegative().optional(),
  waitingOnPlansComplete: z.boolean().optional(),
  /** Durable binding, accepted result/check evidence and the exact next role duty. */
  handoff: TaskHandoffSchema.optional(),
})
const TaskActivity = z.strictObject({
  id: z.int().positive(),
  taskID: z.string().nullable(),
  event: z.string(),
  payload: z.string(),
  createdAt: z.number(),
})
const TaskAttempt = z.strictObject({
  id: z.uuid(),
  number: z.int().positive(),
  state: z.string(),
  startedAt: z.number(),
  artifact: z.string().nullable(),
  tokenCount: z.number().nullable(),
  toolCount: z.int().nonnegative(),
  /** The attempt is the Architect finishing the task; its tokens and tool calls are not recorded. */
  takeover: z.literal(true).optional(),
  /** The model the attempt was assigned, when its policy recorded one. */
  model: AttemptModel.optional(),
  /** Compact activity read; present on the task's latest attempt only. */
  summary: AttemptSummary.optional(),
})
const CurrentTaskActivity = z.strictObject({
  /** All-projects scope: the project the task belongs to. */
  project: ProjectRef.optional(),
  taskID: z.uuid(),
  /** Authorized exact worker association used to scope native activity notifications. */
  workerSessionID: z.string().min(1).optional(),
  attemptID: z.uuid().nullable(),
  foreground: z.enum(["active", "inactive", "unknown"]),
  archived: z.boolean().optional(),
  unknownReason: z.enum(["no-current-attempt", "unavailable"]).nullable(),
  recordedState: TaskState.nullable(),
  waiting: z.boolean(),
  holdReason: z.string().nullable(),
  pendingInput: z.boolean().nullable(),
  pendingPermissions: z.int().nonnegative().nullable(),
  pendingForms: z.int().nonnegative().nullable(),
  outcome: z.enum(["succeeded", "failed", "interrupted"]).nullable(),
  observedAt: z.number().finite().nullable(),
})
export const CurrentActivityOutput = z.strictObject({
  activities: z.array(CurrentTaskActivity).max(40),
})
export type CurrentActivityOutput = z.infer<typeof CurrentActivityOutput>
export type CurrentTaskActivity = z.infer<typeof CurrentTaskActivity>
export const GetOutput = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("found"),
    /** All-projects read: the project the task belongs to. */
    project: ProjectRef.optional(),
    task: TaskSpecSchema,
    classification: TaskClassificationRevision,
    classificationHistory: z.array(TaskClassificationRevision),
    classificationAtRevision: TaskClassificationRevision.nullable().optional(),
    advice: TaskAdviceSnapshot.nullable().default(null),
    auditHistory: z
      .strictObject({ runCount: z.int().positive(), latestRunID: z.uuid().nullable() })
      .optional(),
    reference: TaskReferenceSchema,
    disposition: TaskDispositionRecord.optional(),
    /** Native Rune controls derived from this task's current lifecycle; commands remain explicit RPCs. */
    nativeHeading: z.string().optional(),
    nativeMeta: z.string().optional(),
    nativeProgress: z.int().min(0).max(4).optional(),
    nativeProgressTone: z
      .enum(["neutral", "interactive", "warning", "critical", "success"])
      .optional(),
    nativeCriteria: z.array(z.string()).optional(),
    nativeStats: z
      .array(z.strictObject({ label: z.string(), value: z.string().optional() }))
      .optional(),
    nativeLane: z
      .strictObject({
        originAt: z.number(),
        count: z.number(),
        segments: z.array(
          z.discriminatedUnion("kind", [
            z.strictObject({
              kind: z.literal("active"),
              width: z.number(),
              marks: z.array(
                z.strictObject({
                  left: z.number(),
                  failed: z.boolean(),
                  count: z.number(),
                  fromMs: z.number(),
                  toMs: z.number(),
                }),
              ),
            }),
            z.strictObject({ kind: z.literal("idle"), width: z.number(), label: z.string() }),
          ]),
        ),
      })
      .optional(),
    availableActions: z.array(z.literal("start")).max(1).optional(),
    /** Raw node lifecycle, if planned, distinct from plan-level blocked presentation. */
    recordedState: TaskState.nullable().optional(),
    execution: Execution.optional(),
    architectSessionID: z.string().min(1).optional(),
    attempts: z.array(TaskAttempt).optional(),
    activity: z.array(TaskActivity).optional(),
    integrationReviews: z.array(IntegrationReviewInspectionSchema).max(100).optional(),
  }),
  z.strictObject({ status: z.literal("not_found") }),
  z.strictObject({ status: z.literal("revision_unavailable"), revision: z.literal(1) }),
])
export type TaskDetail = z.infer<typeof GetOutput>
export const NativeTaskGetInput = z.strictObject({
  sessionID: z.string().min(1).max(200),
  taskID: z.union([z.uuid(), TaskReferenceSchema]),
  revision: z.int().positive().optional(),
  classificationRevision: z.int().nonnegative().optional(),
})
export type NativeTaskGetInput = z.infer<typeof NativeTaskGetInput>
const StartInput = z.strictObject({
  taskID: z.uuid(),
  revision: z.literal(1),
  sessionID: z.string().min(1).max(200),
})
const StartedOutput = z.strictObject({
  status: z.enum(["started", "existing"]),
  planID: z.uuid(),
  state: TaskState,
})
/** A start either runs, or is refused with the typed Fallow-config result (nothing queued). */
const StartOutput = z.union([StartedOutput, FallowConfigRequired])
const TaskStartSource = z.strictObject({
  kind: z.enum(["root", "branch"]),
  directory: z.string().min(1),
  branch: z.string().nullable(),
  head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
})
export type TaskStartSource = z.infer<typeof TaskStartSource>
export const OperatorStartInput = z.strictObject({
  target: OperatorTargetSchema.options[1].required({ directory: true }),
  taskID: z.uuid(),
  revision: z.literal(1),
  source: TaskStartSource.optional(),
})
export type OperatorStartInput = z.infer<typeof OperatorStartInput>
const TaskStartSourceRequired = z.strictObject({
  status: z.literal("source_required"),
  reason: z.string(),
  choices: z.array(TaskStartSource),
})
export type TaskStartSourceRequired = z.infer<typeof TaskStartSourceRequired>
const OperatorStartOutput = z.union([StartOutput, TaskStartSourceRequired])
export type StartTaskInput = z.infer<typeof StartInput>
export type StartTaskResult = z.infer<typeof StartedOutput>
export type StartTaskReply = z.infer<typeof StartOutput>
export const Changed = z.strictObject({
  projectDirectory: z.string(),
  version: z.int().nonnegative(),
})

export const NativeTrajectoryInput = z.strictObject({
  sessionID: z.string().min(1).max(200),
  taskID: z.uuid(),
  cursor: z.string().min(1).max(2048).optional(),
})
export const NativeTrajectoryOutput = z.strictObject({
  rows: z.array(
    z.strictObject({
      id: z.string(),
      at: z.number().nullable(),
      kind: z.string(),
      event: z.string().nullable(),
      status: z.string().nullable(),
      tool: z.string().nullable(),
      sessionID: z.string().nullable(),
      attemptID: z.string().nullable().optional(),
      planID: z.string().nullable().optional(),
      from: z.string().nullable().optional(),
      to: z.string().nullable().optional(),
      title: z.string().nullable().optional(),
      route: z.string().nullable().optional(),
      startedAt: z.number().nullable().optional(),
      endedAt: z.number().nullable().optional(),
      inputTokens: z.number().nullable().optional(),
      outputTokens: z.number().nullable().optional(),
      errorType: z.string().nullable().optional(),
      fileTargets: z.unknown().nullable().optional(),
    }),
  ),
  total: z.int().nonnegative(),
  next: z.string().nullable(),
})
export type NativeTrajectoryPage = z.infer<typeof NativeTrajectoryOutput>

export const Tasks = Rpc.define({
  id: "lazers.tasks",
  methods: {
    nativeList: { input: NativeTaskListInput, output: NativeTaskListOutput },
    nativeDetail: { input: NativeTaskGetInput, output: GetOutput },
    nativeTrajectory: { input: NativeTrajectoryInput, output: NativeTrajectoryOutput },
    startOperator: { input: OperatorStartInput, output: OperatorStartOutput },
    start: { input: StartInput, output: StartOutput },
  },
  events: { changed: { schema: Changed } },
})
