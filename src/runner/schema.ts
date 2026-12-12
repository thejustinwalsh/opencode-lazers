import { MAX_PRIORITY, NO_PRIORITY } from "./priority.ts"
import { z } from "zod"
import { WorkerAgent } from "./worker-agent.ts"
import { FALLOW_CHECK_IDS, TaskProposalSchema, dropLegacyHumanEvidence } from "../task.ts"
import { TaskPersonaSchema } from "../personas/schema.ts"
import { PlanWorkspaceBindingSchema } from "./plan-workspace/contract.ts"
import { CodeReviewReviewPolicySchema } from "../code-review/integrations/contract.ts"

export const WorkerPersona = TaskPersonaSchema
export type WorkerPersona = z.infer<typeof WorkerPersona>

export const TaskState = z.enum([
  "queued",
  "ready",
  "running",
  "verifying",
  "accepted",
  "blocked",
  "failed",
  "cancelled",
  "exhausted",
  "incorporated",
])
export type TaskState = z.infer<typeof TaskState>
export const ModelPolicy = z.strictObject({
  providerID: z.string().min(1).describe("Native OpenCode provider ID, passed through unchanged."),
  id: z.string().min(1).describe("Native OpenCode model ID, passed through unchanged."),
  variant: z.string().optional().describe("Optional native variant or reasoning-effort ID."),
})
export type ModelPolicy = z.infer<typeof ModelPolicy>
export const ArchitectContinuityInput = z.strictObject({
  decisions: z
    .array(
      z
        .string()
        .min(1)
        .refine((value) => value.trim().length > 0),
    )
    .describe(
      "Settled product decisions that cannot be retrieved from task/runtime records. Do not copy status, pauses, routes, ownership or temporary coordination holds into user policy; replace superseded decisions.",
    ),
  unresolvedQuestions: z
    .array(
      z
        .string()
        .min(1)
        .refine((value) => value.trim().length > 0),
    )
    .describe(
      "Still-open product questions requiring user input, not routine integration or scheduling steps.",
    ),
})
type ArchitectContinuityInput = z.infer<typeof ArchitectContinuityInput>
/** 1 is the top priority; 0 is none; larger integers are lower, up to the maximum integer. */
const PlanPriority = z.int().min(NO_PRIORITY).max(MAX_PRIORITY)
const PRIORITY_DESCRIPTION =
  "Dispatch priority: 1 is the top priority, 2 is next, and larger integers are lower (up to 2147483647). 0 or omitted means no priority and dispatches after every prioritized plan. Equal priority preserves submission order. Active workers continue."
const StrictPlanInput = z
  .strictObject({
    requestID: z.string().trim().min(1).max(200),
    title: z
      .string()
      .max(120)
      .optional()
      .describe(
        "Optional concise Architect-authored label; preserve verbatim and do not derive from objective.",
      ),
    objective: z.string().trim().min(1),
    draft: z
      .boolean()
      .optional()
      .describe(
        "Set true only to save the plan without admitting it. Submitting a plan otherwise admits it, and the scheduler runs its tasks; run an explicit draft later with lz-plan-command run.",
      ),
    priority: PlanPriority.optional().describe(PRIORITY_DESCRIPTION),
    delivery: z
      .strictObject({
        mergePolicy: z.enum(["manual", "auto"]).default("manual"),
        reviewPolicy: CodeReviewReviewPolicySchema.optional(),
      })
      .optional()
      .describe("GitHub delivery defaults. Auto merge remains opt-in."),
    afterPlans: z
      .array(z.uuid())
      .optional()
      .describe(
        "Block every task in this plan until these same-project plans are integrated, then use that baseline. Use only when the entire plan needs their implemented behavior/API; use task dependencies for narrower prerequisites. Roadmap order or shared registration files alone are not prerequisites.",
      ),
    baseCommit: z
      .string()
      .regex(/^[a-f0-9]{40,64}$/)
      .optional(),
    workspaceMode: z.enum(["shared", "isolated"]).default("shared"),
    workerAgent: WorkerAgent.optional().describe(
      "Exact native worker-agent ID. Omit to use implementor. A selected native agent must exist, be enabled, and have mode subagent or all; audit/refactor work may use auditor.",
    ),
    workerModel: ModelPolicy.optional().describe(
      "Exact user-authorized native provider, model and optional variant/effort; otherwise inherit the selected native agent's current route. LAZERS does not catalog-validate or substitute the selected route.",
    ),
    nodes: z
      .array(
        z.strictObject({
          taskID: z.uuid(),
          revision: z.literal(1),
          reviewedParentTaskID: z
            .uuid()
            .optional()
            .describe(
              "Task ID from another plan whose accepted reviewed commit is the base for this isolated task. The parent must be in the same project and its PR target must be the immediate branch below this task.",
            ),
          workerAgent: WorkerAgent.optional().describe(
            "Native agent for this task. Overrides the plan workerAgent.",
          ),
          persona: TaskPersonaSchema.optional().describe(
            "Optional model-independent worker guidance for this task.",
          ),
        }),
      )
      .min(1)
      .max(100),
    dependencies: z
      .array(
        z.strictObject({
          prerequisite: z.uuid(),
          successor: z.uuid(),
          reviewedParent: z.boolean().optional(),
        }),
      )
      .max(500)
      .describe(
        "Edges for required implemented behavior or source. Shared mode serializes independent work without an edge.",
      ),
    integrationOrder: z.array(z.uuid()).min(1).max(100),
    verification: TaskProposalSchema.shape.verification,
    acceptance: TaskProposalSchema.shape.acceptance,
    dispositions: z
      .array(
        z.strictObject({
          taskID: z.uuid(),
          otherTaskID: z.uuid(),
          relation: z.enum(["distinct", "supplements", "duplicate"]),
          rationale: z.string().trim().min(1),
        }),
      )
      .max(500)
      .default([]),
  })
  .superRefine((plan, ctx) => {
    const ids = new Set(plan.nodes.map((n) => n.taskID))
    const fail = (path: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [path], message })
    if (ids.size !== plan.nodes.length) fail("nodes", "Duplicate task revision")
    if (
      new Set(plan.integrationOrder).size !== ids.size ||
      plan.integrationOrder.length !== ids.size ||
      plan.integrationOrder.some((id) => !ids.has(id))
    )
      fail("integrationOrder", "List each node once in deterministic topological order")
    const reviewedChildren = new Set<string>()
    const localReviewedChildren = new Set<string>()
    const edges = new Set<string>()
    for (const edge of plan.dependencies) {
      const key = `${edge.prerequisite}:${edge.successor}`
      if (edges.has(key)) fail("dependencies", "Duplicate dependency")
      edges.add(key)
      if (edge.reviewedParent) {
        if (reviewedChildren.has(edge.successor))
          fail("dependencies", "A stacked PR has one immediate parent branch")
        if (plan.workspaceMode !== "isolated")
          fail(
            "workspaceMode",
            "Use isolated worktrees to start stacked work from its reviewed parent commit",
          )
        reviewedChildren.add(edge.successor)
        localReviewedChildren.add(edge.successor)
      }
      if (!ids.has(edge.prerequisite) || !ids.has(edge.successor))
        fail("dependencies", "Missing dependency node")
      if (
        plan.integrationOrder.indexOf(edge.prerequisite) >=
        plan.integrationOrder.indexOf(edge.successor)
      )
        fail("dependencies", "Cycle or integration order violates dependency")
    }
    for (const node of plan.nodes) {
      if (node.reviewedParentTaskID && ids.has(node.reviewedParentTaskID))
        fail("nodes", "A reviewed parent task must belong to another plan")
      if (node.reviewedParentTaskID && localReviewedChildren.has(node.taskID))
        fail("nodes", "A task cannot have both an in-plan and cross-plan reviewed parent")
      if (node.reviewedParentTaskID && plan.workspaceMode !== "isolated")
        fail(
          "workspaceMode",
          "Use isolated worktrees when starting from a reviewed task in another plan",
        )
    }
    const verificationIDs = new Set(plan.verification.map((v) => v.id))
    if (verificationIDs.size !== plan.verification.length)
      fail("verification", "Duplicate verification ID")
    const reserved = FALLOW_CHECK_IDS.find((id) => verificationIDs.has(id))
    if (reserved)
      fail("verification", `Verification ID ${reserved} is reserved for the runtime's Fallow audit`)
    if (new Set(plan.acceptance.map((a) => a.id)).size !== plan.acceptance.length)
      fail("acceptance", "Duplicate acceptance ID")
    for (const assertion of plan.acceptance)
      for (const evidence of assertion.evidence) {
        if (evidence.kind === "verification" && !verificationIDs.has(evidence.verificationID))
          fail("acceptance", "Reference a declared graph verification ID")
      }
    for (const disposition of plan.dispositions) {
      if (disposition.taskID === disposition.otherTaskID)
        fail("dispositions", "Cannot relate a task to itself")
      if (!ids.has(disposition.taskID)) fail("dispositions", "Source task must belong to this plan")
    }
  })
/** New plan submissions: baseCommit defaults to the validated creator workspace's HEAD. */
export const PlanSubmissionInput = StrictPlanInput
/**
 * Stored plan bodies and revisions: retired `kind: "human"` acceptance evidence
 * is read and dropped, so it never gates and never makes a plan unreadable.
 */
const SavedPlanInput = StrictPlanInput.safeExtend({
  baseCommit: z.string().regex(/^[a-f0-9]{40,64}$/),
  home: PlanWorkspaceBindingSchema.optional(),
  /** Operator Start's isolated execution branch prefix; never the integration target. */
  startBranch: z
    .string()
    .regex(/^lazers\/task-[a-f0-9-]+$/)
    .optional(),
}).superRefine((plan, ctx) => {
  if (plan.startBranch && (plan.workspaceMode !== "isolated" || plan.nodes.length !== 1))
    ctx.addIssue({
      code: "custom",
      path: ["startBranch"],
      message: "A Start branch requires one isolated task",
    })
})
export const PlanInput = z.preprocess(dropLegacyHumanEvidence, SavedPlanInput)
export type PlanInput = z.infer<typeof SavedPlanInput>

type IntegrationCommandFields = {
  action: string
  targetBranch?: string
  expectedTargetHead?: string
  targetBaseBranch?: string
  targetBaseRevision?: string
  targetTaskIDs?: string[]
  targetRemote?: string
  landingTaskID?: string
  mergePolicy?: "manual" | "auto"
  stackPolicy?: "independent" | "together"
  reviewPolicy?: {
    requiredReviewers?: string[]
    requiredChecks?: string[]
    requiredHumanApprovals?: number
    reviewApps?: string[]
    promoteDraft?: boolean
    draftChecks?: string[]
  }
  targetPullRequest?: unknown
  reconcileTargetHead?: boolean
  batchTaskIDs?: string[]
  integrationAttempts?: { taskID: string; attemptID: string }[]
  integrationReviewID?: string
  taskID?: string
  reason?: string
}

type CommandValidationIssue = { path: string[]; message: string }

const INTEGRATION_TARGET_REQUIRED_FIELDS = [
  "targetBranch",
  "expectedTargetHead",
  "targetBaseBranch",
  "targetBaseRevision",
  "targetTaskIDs",
  "reason",
] as const

function targetReconciliationIssues(input: IntegrationCommandFields): CommandValidationIssue[] {
  if (!input.reconcileTargetHead) return []
  const fields = [
    ["targetPullRequest", input.targetPullRequest],
    ["targetRemote", input.targetRemote],
    ["landingTaskID", input.landingTaskID],
    ["mergePolicy", input.mergePolicy],
    ["stackPolicy", input.stackPolicy],
  ] as const
  const field = fields.find(([, value]) => value !== undefined)
  return field
    ? [
        {
          path: [field[0]],
          message: "Target reconciliation preserves the existing target identity",
        },
      ]
    : []
}

function hasTargetMetadata(input: IntegrationCommandFields): boolean {
  return [
    input.targetBaseBranch,
    input.targetBaseRevision,
    input.targetTaskIDs,
    input.targetRemote,
    input.landingTaskID,
    input.mergePolicy,
    input.stackPolicy,
    input.reviewPolicy,
    input.targetPullRequest,
    input.reconcileTargetHead,
  ].some((value) => value !== undefined)
}

function integrationTargetIssues(input: IntegrationCommandFields): CommandValidationIssue[] {
  if (input.action === "integration-target") return targetReconciliationIssues(input)
  return hasTargetMetadata(input)
    ? [
        {
          path: ["action"],
          message: "Target metadata fields require integration-target",
        },
      ]
    : []
}

function hasExactIntegrationAttemptSelections(
  selections: { taskID: string; attemptID: string }[],
  taskIDs: string[],
): boolean {
  if (selections.length !== taskIDs.length) return false
  const selectedTasks = new Set(selections.map((selection) => selection.taskID))
  const selectedAttempts = new Set(selections.map((selection) => selection.attemptID))
  return (
    selectedTasks.size === selections.length &&
    selectedAttempts.size === selections.length &&
    taskIDs.every((taskID) => selectedTasks.has(taskID))
  )
}

function batchIntegrationIssues(input: IntegrationCommandFields): CommandValidationIssue[] {
  const batch = input.batchTaskIDs
  if (!batch) return []
  const issues: CommandValidationIssue[] = []
  if (input.action !== "integrated")
    issues.push({ path: ["batchTaskIDs"], message: "Batch task IDs require integrated" })
  if (!input.taskID || !batch.includes(input.taskID))
    issues.push({
      path: ["batchTaskIDs"],
      message: "The integration task must belong to its shared batch",
    })
  if (new Set(batch).size !== batch.length)
    issues.push({ path: ["batchTaskIDs"], message: "Batch task IDs must be unique" })
  return issues
}

function integrationAttemptSelectionIssues(
  input: IntegrationCommandFields,
): CommandValidationIssue[] {
  const selections = input.integrationAttempts
  if (!selections) return []
  if (input.action !== "integrated" || !input.taskID)
    return [
      {
        path: ["integrationAttempts"],
        message: "Integration attempt selections require task-scoped integrated",
      },
    ]
  const taskIDs = input.batchTaskIDs ?? [input.taskID]
  return hasExactIntegrationAttemptSelections(selections, taskIDs)
    ? []
    : [
        {
          path: ["integrationAttempts"],
          message: "Integration attempt selections must identify every selected task exactly once",
        },
      ]
}

function integrationReviewSelectionIssues(
  input: IntegrationCommandFields,
): CommandValidationIssue[] {
  return input.integrationReviewID !== undefined &&
    (input.action !== "integrated" ||
      input.taskID !== undefined ||
      input.batchTaskIDs !== undefined)
    ? [
        {
          path: ["integrationReviewID"],
          message: "Explicit Auditor review selection requires plan-scoped integrated",
        },
      ]
    : []
}

function integrationCommandIssues(input: IntegrationCommandFields): CommandValidationIssue[] {
  return [
    ...integrationTargetIssues(input),
    ...batchIntegrationIssues(input),
    ...integrationAttemptSelectionIssues(input),
    ...integrationReviewSelectionIssues(input),
  ]
}

export const DispatchPause = z.strictObject({
  reason: z.string(),
  untilPlans: z.array(z.uuid()),
  /** Present when the whole project or every project is paused; absent for a plan's own pause. */
  level: z.enum(["project", "global"]).optional(),
})
export type DispatchPause = z.infer<typeof DispatchPause>

export const planCommandRequiredFields = {
  integrated: ["targetBranch", "artifact", "reason"],
  "integration-target": INTEGRATION_TARGET_REQUIRED_FIELDS,
  "adopt-descendant": [
    "taskID",
    "attemptID",
    "artifact",
    "descendantCommit",
    "targetBranch",
    "reason",
  ],
  "verify-retained": [
    "projectID",
    "planRevision",
    "taskRevision",
    "taskID",
    "attemptID",
    "artifact",
    "reason",
  ],
  "request-changes": ["taskID", "reason"],
  "retained-repair": ["taskID", "attemptID", "artifact", "reason"],
  "settle-startup": ["taskID", "attemptID", "reason"],
  "takeover-submit": ["taskID", "reason"],
  "change-model": ["model", "expectedModel", "reason"],
  "amend-scope": ["taskID", "reason"],
  reassign: ["targetSessionID"],
  resume: ["reason"],
} as const

export const CommandInput = z
  .strictObject({
    requestID: z.string().trim().min(1).max(200),
    planID: z.uuid(),
    action: z
      .enum([
        "run",
        "cancel",
        "pause",
        "unpause",
        "audit",
        "reconcile",
        "reassign",
        "resume",
        "retry",
        "integrated",
        "integration-target",
        "schedule",
        "amend-scope",
        "adopt-descendant",
        "settle-startup",
        "request-changes",
        "retained-repair",
        "verify-retained",
        "takeover-submit",
        "change-model",
      ])
      .describe(
        "Use request-changes with taskID and reason to return accepted work or a verified scope divergence to its bound worker. Include the finding when a combined check failed. Plan controls include schedule/run/cancel and pause/unpause. Pause stops new dispatch while active workers finish; resumeAfterPlans optionally unpauses after integration. Use integration-target before landing to bind selected tasks to an existing local branch created or inspected through configured repository tooling, its reviewed base, exact observed head and optional external PR metadata; integrated records reviewed target ranges without switching checkouts or merging into the default branch. For a reviewed branch rewrite, integration-target with reconcileTargetHead=true explicitly acknowledges the new head against the prior observation without claiming the intervening range was integrated. Cancellation is an intentional stop, not temporary coordination. Other controls include audit/reconcile, evidence, and reviewed integration. A held cleanup retries by itself when its observed facts change; it never forces removal. resume continues the exact retained terminal worker; it also narrowly recovers the original cancelled retained-repair attempt only when durable/native evidence proves the runtime's unprompted repair-fence failure. Supply exact taskID and attemptID; resume does not silently override intentional cancellation or unrelated holds; resolve the reason and choose explicit resume/retry, reconciliation or replanning as appropriate. Without taskID, resume re-runs the combined check of a blocked, unaccepted plan on its current candidate; it never prompts accepted workers. verify-retained binds projectID, planRevision, taskID/taskRevision, latest attemptID and exact artifact; it verifies that commit in a temporary worktree with the task's ordinary checks, without an implementation turn, and records pass or fail. Run it again after a failure; combined acceptance is the ordinary combined check. takeover-submit (taskID, reason) sends a task you took over with lz-request-handoff, as committed in its workspace, to the ordinary verification. See each field description for the narrow retained-repair, descendant-adoption and startup-settlement bindings.",
      ),
    reason: z
      .string()
      .min(1)
      .describe("Brief user-facing explanation; keep detailed evidence in linked notes.")
      .optional(),
    model: ModelPolicy.optional().describe(
      "For change-model only: exact explicitly authorized replacement provider/model/effort. Does not resume or unpause work.",
    ),
    expectedModel: ModelPolicy.optional().describe(
      "For change-model only: exact route being replaced. With taskID, attemptID is required and the same stopped attempt/session/workspace is retained.",
    ),
    priority: PlanPriority.optional().describe(PRIORITY_DESCRIPTION),
    afterPlans: z.array(z.uuid()).optional(),
    resumeAfterPlans: z
      .array(z.uuid())
      .optional()
      .describe(
        "For pause: automatically unpause when these same-project plans are integrated. Omit for manual unpause. Active workers finish; only new dispatch pauses.",
      ),
    workspaceMode: z.enum(["shared", "isolated"]).optional(),
    baseCommit: z
      .string()
      .regex(/^[a-f0-9]{40,64}$/)
      .optional()
      .describe(
        "Explicit retry baseline for shared retry, or to advance a wholly unstarted plan to reviewed source on current HEAD. Existing attempts retain their baseline.",
      ),
    targetSessionID: z.string().min(1).max(200).optional(),
    taskID: z
      .uuid()
      .optional()
      .describe("Exact task revision for retained candidate verification."),
    attemptID: z
      .uuid()
      .optional()
      .describe(
        "Exact latest attempt to resume or recover; retained-repair recovery does not create a replacement attempt.",
      ),
    reviewInputID: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("Exact tagged native review input for reconcile. Supply taskID and attemptID."),
    scopeAdditions: TaskProposalSchema.shape.writeScope.min(1).optional(),
    scopeRemovals: TaskProposalSchema.shape.writeScope
      .min(1)
      .optional()
      .describe(
        "Exact supplemental scope patterns to revoke for stopped work; original task scope remains.",
      ),
    scopeReplacement: TaskProposalSchema.shape.writeScope
      .min(1)
      .optional()
      .describe(
        "amend-scope only, alone: narrow-only replacement of the task's whole effective edit scope (original plus amendments). Each pattern is an exact file or literal folder subtree (dir/**) the current edit scope covers. Allowed for an unstarted task, or its active isolated attempt whose committed, staged, unstaged and untracked changes all stay covered by the replacement or the unchanged createScope; uncovered paths are listed and nothing is discarded. createScope and protectedScope are unchanged and naming a protected path releases nothing. Afterwards only edit and create paths are authorized (no implied files beside them); the previous reservation stays held until the scope instruction reaches the worker. Widen later with scopeAdditions.",
      ),
    artifact: z
      .string()
      .max(128)
      .optional()
      .describe(
        "Exact full committed candidate identity. verify-retained also accepts the clean HEAD strictly descending from the previous artifact of the current authorized same-worker repair, or an external descendant explicitly bound by externalPredecessor; original idle/resources remain separate.",
      ),
    externalPredecessor: z
      .string()
      .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
      .optional()
      .describe(
        "verify-retained only: the latest failed attempt's exact recorded artifact. Explicitly qualify artifact as its reviewed strict external descendant while the plan is running with an effective dispatch pause and the task is ready. Checks run in a fresh native checkout; neither source HEAD nor a clean home is required. The failed attempt and pause remain unchanged.",
      ),
    descendantCommit: z
      .string()
      .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
      .optional()
      .describe("Exact reviewed descendant commit at the candidate checkout's HEAD."),
    candidateWorkspace: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        "adopt-descendant only: absolute path to a registered native checkout of this repository, separate from the project, plan home, and worker checkout. Omit to keep legacy adoption bound to the plan home.",
      ),
    adoptionID: z.uuid().optional(),
    targetBranch: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Required for integrated, integration-target and adopt-descendant. The reviewed local target branch, not an assumed default. Adoption requires the candidate checkout to be on this branch; the runner does not switch checkouts or merge into the default branch.",
      ),
    expectedTargetHead: z
      .string()
      .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
      .optional(),
    targetBaseBranch: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("Reviewed immediate base branch for integration-target."),
    targetBaseRevision: z
      .string()
      .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
      .optional()
      .describe(
        "Full base commit ID. For a new GitHub target without targetPullRequest, read the exact remote ref with git ls-remote --heads <remote> refs/heads/<base-branch>. Use the local ref for a local target or an explicitly linked same-repository parent not yet published. Preserve the recorded base when updating a target; targetPullRequest uses GitHub's PR comparison.",
      ),
    targetTaskIDs: z
      .array(z.uuid())
      .min(1)
      .max(100)
      .refine((taskIDs) => new Set(taskIDs).size === taskIDs.length)
      .optional()
      .describe("Selected same-project tasks bound to one shared integration target."),
    targetRemote: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe("Named Git remote whose push repository owns the PR target."),
    landingTaskID: z
      .uuid()
      .optional()
      .describe("The one selected task that owns delivery for this integration target."),
    mergePolicy: z.enum(["manual", "auto"]).optional(),
    stackPolicy: z.enum(["independent", "together"]).optional(),
    reviewPolicy: CodeReviewReviewPolicySchema.optional(),
    reconcileTargetHead: z
      .boolean()
      .optional()
      .describe(
        "For integration-target only: explicitly acknowledge a reviewed rewrite of the selected branch, guarded by its previously observed head.",
      ),
    targetPullRequest: z
      .strictObject({
        id: z.string().min(1).max(256),
        number: z.int().positive().nullable(),
        url: z.url(),
        title: z.string().max(512).nullable(),
      })
      .nullable()
      .optional(),
    batchTaskIDs: z.array(z.uuid()).min(2).max(100).optional(),
    integrationAttempts: z
      .array(z.strictObject({ taskID: z.uuid(), attemptID: z.uuid() }))
      .min(1)
      .max(100)
      .optional()
      .describe(
        "Exact accepted source attempt for every selected task when an artifact matches multiple attempts.",
      ),
    integrationReviewID: z
      .uuid()
      .optional()
      .describe(
        "Cleanup-blocked plan landing only: explicitly select a completed Auditor review to append a receipt. The exact review must match the current plan scope, artifact, participants and target, and its final commit must be contained in the current target; an invalid selection never falls back.",
      ),
    projectID: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("Current native project identity for retained verification."),
    planRevision: z
      .int()
      .positive()
      .optional()
      .describe("Current plan revision for retained verification."),
    taskRevision: z
      .int()
      .positive()
      .optional()
      .describe("Current task revision for retained verification."),
  })
  .superRefine((input, context) => {
    const required =
      Object.entries(planCommandRequiredFields).find(([action]) => action === input.action)?.[1] ??
      []
    for (const field of required) {
      const value = input[field]
      if (value === undefined || (typeof value === "string" && !value.trim()))
        context.addIssue({
          code: "custom",
          path: [field],
          message:
            input.action === "integrated" && field === "targetBranch"
              ? "Integration requires a reviewed target branch (targetBranch)"
              : `${input.action} requires ${field}`,
        })
    }
    if (input.action === "change-model") {
      if (Boolean(input.taskID) !== Boolean(input.attemptID))
        context.addIssue({
          code: "custom",
          path: ["action"],
          message: "For task-scoped change-model, supply taskID and attemptID together",
        })
    } else if (input.model || input.expectedModel)
      context.addIssue({
        code: "custom",
        path: ["model"],
        message: "Model changes require change-model",
      })
    for (const issue of integrationCommandIssues(input))
      context.addIssue({ code: "custom", path: issue.path, message: issue.message })
  })
  .superRefine((input, context) => {
    if (input.scopeRemovals && input.action !== "amend-scope")
      context.addIssue({
        code: "custom",
        path: ["scopeRemovals"],
        message: "Scope removals require amend-scope",
      })
    if (
      input.scopeReplacement &&
      (input.action !== "amend-scope" || input.scopeAdditions || input.scopeRemovals)
    )
      context.addIssue({
        code: "custom",
        path: ["scopeReplacement"],
        message: "A scope replacement is its own amend-scope, without additions or removals",
      })
    if (input.action === "retained-repair") {
      if (input.artifact && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.artifact))
        context.addIssue({
          code: "custom",
          path: ["artifact"],
          message: "Retained repair requires an exact full commit identity",
        })
    }
    if (
      input.reviewInputID !== undefined &&
      (input.action !== "reconcile" || !input.taskID || !input.attemptID)
    )
      context.addIssue({
        code: "custom",
        path: ["reviewInputID"],
        message: "Review input requires reconcile, taskID and attemptID",
      })
  })
  .superRefine((command, context) => {
    if (command.externalPredecessor && command.action !== "verify-retained")
      context.addIssue({
        code: "custom",
        path: ["externalPredecessor"],
        message: "externalPredecessor is only supported by verify-retained",
      })
    if (command.candidateWorkspace !== undefined && command.action !== "adopt-descendant")
      context.addIssue({
        code: "custom",
        path: ["candidateWorkspace"],
        message: "candidateWorkspace is only supported by adopt-descendant",
      })
    if (command.action === "resume" && !command.taskID) {
      for (const field of ["attemptID", "workspaceMode", "baseCommit"] as const)
        if (command[field] !== undefined)
          context.addIssue({
            code: "custom",
            path: [field],
            message: "Plan-level combined verification resume cannot change task controls",
          })
    }
    if (command.action === "verify-retained") {
      if (command.artifact && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(command.artifact))
        context.addIssue({
          code: "custom",
          path: ["artifact"],
          message: "Retained verification requires an exact full commit identity",
        })
    }
  })
export type CommandInput = z.infer<typeof CommandInput>

export type Finding = {
  id: string
  code: string
  taskIDs: string[]
  evidence: string
  actions: string[]
}
export const MAX_EXECUTION_PLAN_WAIT_REFERENCES = 100
export const ExecutionPlanWait = z.strictObject({
  planID: z.uuid(),
  title: z.string().max(120).nullable(),
  state: z.string().max(80).nullable(),
  version: z.int().positive().nullable(),
  reason: z.string().max(400).nullable(),
})
export type ExecutionPlanWait = z.infer<typeof ExecutionPlanWait>
export type Execution = {
  planID: string
  taskID: string
  state: TaskState
  version: number
  reason: string | null
  waitingOn: string[]
  waitingOnPlans?: ExecutionPlanWait[]
  waitingOnPlansCount?: number
  waitingOnPlansComplete?: boolean
  dispatchPause?: DispatchPause
}
