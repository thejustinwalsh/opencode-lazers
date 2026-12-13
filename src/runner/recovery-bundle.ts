import { planClosedByTaskDeliveries } from "./integration/merged-delivery.ts"
import { legacyConcernWorkerActive, phaseOwnsNextAction } from "./task-phase.ts"
import { existsSync } from "node:fs"
import { z } from "zod"
import { fingerprint } from "../identity.ts"
import { taskStateView, taskExplanation } from "../tasks/task-state.ts"
import { taskReasonView, taskTitle } from "../tasks/presentation.ts"
import { gitAsync } from "./artifacts.ts"
import { holdFamily, holdActions, unblockingActions } from "./hold-actions.ts"
import type { HostSession, RunnerHost } from "./host.ts"
import { availablePlanCommands, planCommandProblem } from "./plan-commands.ts"
import { messageID } from "./runtime-helpers.ts"
import { readRecoveryBrief, renderRecoveryBrief } from "../recovery/brief.ts"
import { healthConcernID } from "../recovery/concern-id.ts"
import { readCheckpoints } from "../recovery/corrections.ts"
import { HEALTH_CHECK_RULE, openConcerns, type OpenConcern } from "../recovery/detector.ts"
import { runbook } from "../guidance/index.ts"
import { noticeMarker } from "./notice-marker.ts"
import { addOutboxReceipt } from "./store.ts"
import type { AttemptRow, NodeRow, OutboxRow, PlanRow, RunnerStore } from "./store.ts"
import { planIs, planJoin } from "./identity-read.ts"

/**
 * Recovery bundle: everything stale that waits for an Architect decision, delivered as one notice.
 *
 * A failed task or a held plan waits for its Architect to choose an unblocking action. When
 * Architect contact was paused, or the notice went unanswered, that work sat for days. The
 * scheduler therefore collects every item that still needs a decision, once it is stale and
 * its phase permits recovery, and groups decisions by their current Architect in the outbox.
 *
 * No state is added here. An item is a reading of existing plan, node and attempt states; the
 * bundle is an outbox row (`status: "recovery-bundle"`) plus a `RECOVERY_BUNDLE_RAISED`
 * transition; the Architect resolves items with the commands that already exist.
 */

/** A plan or task is stale when nothing meaningful happened to it for this long. */
export const RECOVERY_STALE_MS = 2 * 3_600_000
/** A delivered bundle that stays unanswered is raised again, replacing itself, after this long. */
export const RECOVERY_REPRAISE_MS = 6 * 3_600_000
/** A bundle that could not reach an Architect is tried again no sooner than this. */
const RECOVERY_RETRY_MS = 5 * 60_000

export const RECOVERY_BUNDLE_STATUS = "recovery-bundle"
export const HEALTH_CHECK_STATUS = "worker-health-check"
export const RECOVERY_BUNDLE_EVENT = "RECOVERY_BUNDLE_RAISED"

/**
 * Events that record what the runtime observed or delivered, not what happened to the work. They
 * never make an item look fresh: otherwise a hold that is re-observed every tick never goes stale.
 */
const NOISE_EVENT_PREFIXES = [
  "OUTCOME_",
  "ARCHITECT_",
  "CLEANUP_",
  "CANCELLATION_CLEANUP",
  "EFFECT_",
  "SOURCE_",
  "PLAN_STEP_",
  "PLAN_DELIVERY",
  "OWNER_",
  "WORKER_",
  "WORKTREES_",
  "CANCELLED_WORKTREES_",
  "QUEUE_REVIEW_",
  "RECOVERY_BUNDLE_",
]

const RecoveryKind = z.enum([
  "held-plan",
  "failed-task",
  "accepted-unintegrated",
  "cleanup-blocked",
  "stuck-cancelling",
  /** A deterministic rule matched the trajectory of live work; the Architect decides its course. */
  "worker-concern",
])
export type RecoveryKind = z.infer<typeof RecoveryKind>

const RecoveryReuse = z.strictObject({
  /** The attempt (or plan) artifact commit available to reuse. */
  artifact: z.string().nullable(),
  /** Whether the artifact is already an ancestor of the landing branch; null when unknown. */
  artifactInLanding: z.boolean().nullable(),
  /** Every recorded verification of the artifact passed; null when none was recorded. */
  checksPassed: z.boolean().nullable(),
  /** The owned worktree of the latest attempt, when one still exists. */
  worktree: z
    .strictObject({
      path: z.string(),
      unmergedCommits: z.number().int().nonnegative(),
      uncommitted: z.boolean(),
    })
    .nullable(),
  /** The latest attempt's worker session: gone, or still there but not working. */
  worker: z.enum(["none", "missing", "present"]),
})
export type RecoveryReuse = z.infer<typeof RecoveryReuse>

const RecoveryRecommendation = z.strictObject({
  /** A `lz-plan-command` action, or null when only a review can decide. */
  action: z.string().nullable(),
  because: z.string(),
})

const RecoveryItem = z.strictObject({
  /** Stable while the condition is unchanged; a changed state or reason is a new item. */
  key: z.string(),
  kind: RecoveryKind,
  planID: z.string(),
  taskID: z.string().nullable(),
  /** The human reference of the task, `LZ-n`. */
  reference: z.string().nullable(),
  title: z.string(),
  state: z.string(),
  /** The one word the panels use for this state. */
  stateLabel: z.string(),
  /** The same user sentence the panels show for the reason. */
  explanation: z.string().nullable(),
  /** The recorded runtime reason. */
  reason: z.string().nullable(),
  holdFamily: z.string().nullable(),
  ageMs: z.number().int().nonnegative(),
  /** Unblocking actions the plan's current state accepts for this item. */
  actions: z.array(z.string()),
  reuse: RecoveryReuse,
  recommendation: RecoveryRecommendation,
  /** What decides a live item, as the notice prints it; read when the notice is raised. */
  brief: z.array(z.string()).optional(),
  attemptID: z.string().optional(),
  /** The recorded concern behind a live item. */
  concern: z
    .strictObject({
      concernID: z.string(),
      version: z.number().int().positive(),
      ruleID: z.string(),
      line: z.string(),
      boundary: z.strictObject({
        fromSequence: z.number().int().nonnegative(),
        throughSequence: z.number().int().nonnegative(),
      }),
    })
    .optional(),
})
export type RecoveryItem = z.infer<typeof RecoveryItem>

export const RecoveryBundle = z.strictObject({
  status: z.literal(RECOVERY_BUNDLE_STATUS),
  /** The anchor plan: the plan the outbox row hangs on. */
  planID: z.string(),
  version: z.number().int().nonnegative(),
  raisedAt: z.number(),
  /** One more than the bundles raised before it in this project. */
  generation: z.number().int().positive(),
  count: z.number().int().nonnegative(),
  planIDs: z.array(z.string()),
  staleAfterMs: z.number(),
  /** The outbox row this bundle replaces, when an earlier one was still open. */
  replaces: z.string().nullable(),
  /** Items an earlier bundle already gave in full; this one only names them. */
  told: z.array(z.string()).optional(),
  items: z.array(RecoveryItem),
})
export type RecoveryBundle = z.infer<typeof RecoveryBundle>

/** What the panels may read: that a bundle exists and how many items it carries. */
export type RecoveryBundleStatus = {
  items: number
  open: { outboxID: string; state: string; raisedAt: number; count: number } | null
}

export type RecoveryFacts = {
  kind: RecoveryKind
  family: string | undefined
  hasTask: boolean
  reuse: RecoveryReuse
  actions: readonly string[]
}

/**
 * The advice for one item, computed from facts only. The Architect decides.
 * Rules run in order; a recommendation the item cannot take falls back to its first action.
 */
export function recommend(facts: RecoveryFacts): z.infer<typeof RecoveryRecommendation> {
  const { reuse, kind, family } = facts
  const pick = (action: string, because: string) =>
    facts.actions.includes(action)
      ? { action, because }
      : {
          action: facts.actions[0] ?? null,
          because: `${because} (${action} is not available in this state)`,
        }
  const short = reuse.artifact?.slice(0, 8)
  if (reuse.artifactInLanding === true) {
    if (kind === "accepted-unintegrated" || kind === "cleanup-blocked")
      return pick(
        "integrated",
        `Artifact ${short} is already in the landing branch; record the integration`,
      )
    if (facts.hasTask)
      return pick(
        "cancel",
        `Artifact ${short} is already in the landing branch; the work is done, cancel and dispose the task`,
      )
  }
  if (kind === "stuck-cancelling")
    return pick("reconcile", "Cancellation is not progressing; reconcile re-observes it")
  if (kind === "accepted-unintegrated")
    return {
      action: null,
      because: `Artifact ${short} passed review but is not in the landing branch; merge it, then record integrated, or request changes on the task with concrete feedback`,
    }
  if (kind === "cleanup-blocked") {
    if (reuse.worktree?.uncommitted || reuse.worktree?.unmergedCommits)
      return pick(
        "reconcile",
        "The preserved worktree holds uncommitted or unmerged work; commit or merge it, then reconcile",
      )
    return pick("reconcile", "Cleanup retries when facts change; reconcile re-observes it now")
  }
  if (family === "scope-divergence")
    return pick(
      "amend-scope",
      "The change diverged from the task's scope and checks passed; the worker's reason is in the hold reason. Accept it with amend-scope and a reason, return it with request-changes, or cancel",
    )
  if (family === "scope-violation")
    return pick("amend-scope", "The change reached outside the write scope; decide the scope")
  if (family === "uncertain-effect")
    return pick("reconcile", "An effect result is uncertain; reconcile re-observes it")
  const tree = reuse.worktree
  if (tree && !tree.uncommitted && tree.unmergedCommits > 0 && reuse.checksPassed === true)
    return pick(
      "verify-retained",
      `The worktree holds ${tree.unmergedCommits} unmerged commit(s) and recorded checks passed; verify that commit`,
    )
  if (tree && (tree.uncommitted || tree.unmergedCommits > 0))
    return pick(
      "retained-repair",
      "The worktree holds unfinished work; continue it with retained-repair instead of starting over",
    )
  if (reuse.artifact && reuse.checksPassed === true)
    return pick("verify-retained", `Artifact ${short} has passing checks; verify it and accept`)
  if (reuse.artifact)
    return pick(
      "retained-repair",
      `Artifact ${short} exists but its checks did not pass; repair it`,
    )
  if (reuse.worker === "present")
    return pick("resume", "No artifact yet and the worker session is still there; resume it")
  if (facts.hasTask || family === "dispatch-failed")
    return pick("retry", "No artifact and no live worker; start a fresh attempt")
  return pick("reconcile", "Re-observe the plan and continue")
}

/** The rendering the panels already use: state word and user sentence for one recorded state. */
function presentation(input: {
  taskID: string
  title: string
  state: string
  reason: string | null
  reference?: string
}) {
  const failed = input.state === "failed" || input.state === "exhausted"
  const view = taskStateView({
    taskID: input.taskID,
    title: input.title,
    status: input.state,
    reason: input.reason,
    waiting: !failed && Boolean(input.reason),
    holdReason: failed ? null : input.reason,
    ordinal: 0,
    contextOnly: false,
    prerequisites: [],
    successors: [],
    ...(input.reference ? { reference: input.reference } : {}),
  })
  return {
    label: view.label,
    explanation:
      taskExplanation(view, {
        hold: input.reason ? [input.reason] : [],
        failure: input.reason,
      }) ?? null,
  }
}

const PLAN_STATE_WORD: Readonly<Record<string, string>> = {
  blocked: "Held",
  failed: "Failed",
  accepted: "Accepted, not integrated",
  "cleanup-blocked": "Cleanup blocked",
  cancelling: "Cancelling",
}

/** Plan states whose tasks can still be recovered. Cancelled and integrated work is excluded. */
const STUCK_PLAN_STATES = [
  "blocked",
  "failed",
  "accepted",
  "cleanup-blocked",
  "cancelling",
] as const
const OPEN_PLAN_STATES = new Set([
  "draft",
  "running",
  "blocked",
  "accepted",
  "cleanup-blocked",
  "failed",
])

export type RecoveryDeps = {
  store: RunnerStore
  host: Pick<RunnerHost, "session" | "outcomeInbox">
  directory: string
  projectID: string
  owner: string
  now: () => number
  validArchitect: (session: HostSession | null | undefined) => session is HostSession
  ensureArchitectOwner: (
    plan: PlanRow,
    previous: HostSession | null | undefined,
    adopt?: boolean,
  ) => Promise<HostSession>
  git?: (directory: string, args: string[]) => Promise<string>
  exists?: (path: string) => boolean
}

export class RecoveryBundles {
  private readonly git: NonNullable<RecoveryDeps["git"]>
  private readonly exists: NonNullable<RecoveryDeps["exists"]>
  constructor(private readonly deps: RecoveryDeps) {
    this.git = deps.git ?? ((directory, args) => gitAsync(directory, args))
    this.exists = deps.exists ?? existsSync
  }

  /** Milliseconds since the plan last changed for a reason that is not an observation. */
  private idleSince(planID: string): number {
    const clauses = NOISE_EVENT_PREFIXES.map(() => "event NOT LIKE ?").join(" AND ")
    const last = this.deps.store.read(
      (db) =>
        db
          .query<{ at: number | null }, string[]>(
            `SELECT max(created_at) AS at FROM runner_transitions WHERE ${planIs(db, "runner_transitions")} AND ${clauses}`,
          )
          .get(planID, ...NOISE_EVENT_PREFIXES.map((prefix) => `${prefix}%`))?.at ?? null,
    )
    return last === null ? Number.POSITIVE_INFINITY : this.deps.now() - last
  }

  private async live(attempts: AttemptRow[]): Promise<boolean> {
    for (const attempt of attempts) {
      if (!["preparing", "running", "verifying"].includes(attempt.state)) continue
      const session = await this.deps.host.session(attempt.session_id)
      if (
        session &&
        (session.busy ||
          session.pendingInput ||
          (session.pendingPermissions ?? 0) > 0 ||
          (session.pendingForms ?? 0) > 0)
      )
        return true
    }
    return false
  }

  private async inLanding(
    artifact: string,
    landing: () => Promise<string | null>,
  ): Promise<boolean | null> {
    const head = await landing()
    if (!head) return null
    const { directory } = this.deps
    try {
      await this.git(directory, ["merge-base", "--is-ancestor", artifact, head])
      return true
    } catch {
      try {
        await this.git(directory, ["cat-file", "-e", `${artifact}^{commit}`])
        return false
      } catch {
        return null
      }
    }
  }

  /**
   * Whether every verification recorded for this artifact passed, null when none was recorded.
   * Folded in SQL so no evidence body reaches JavaScript.
   */
  private checksPassed(planID: string, taskID: string, artifact: string): boolean | null {
    const row = this.deps.store.read((db) =>
      db
        .query<{ total: number; passed: number }, [string, string, string]>(
          `WITH v AS (
             SELECT CASE WHEN json_valid(body) THEN json_extract(body,'$.artifact') END AS artifact,
                    CASE WHEN json_valid(body) AND json_type(body,'$.artifact')='text' THEN
                      json_type(body,'$.exitCode')||':'||json_extract(body,'$.exitCode') END AS exit_code,
                    CASE WHEN json_valid(body) THEN json_type(body,'$.timedOut') END AS timed_out
             FROM runner_evidence WHERE plan_id=? AND task_id=? AND kind='verification'
           )
           SELECT count(*) AS total,
                  coalesce(sum(CASE WHEN exit_code IN ('integer:0','real:0.0')
                    AND coalesce(timed_out,'')<>'true' THEN 1 ELSE 0 END),0) AS passed
           FROM v WHERE artifact=?`,
        )
        .get(planID, taskID, artifact),
    )
    return row && row.total ? row.total === row.passed : null
  }

  private async worktree(attempt: AttemptRow | undefined, landing: () => Promise<string | null>) {
    if (!attempt) return null
    const path = attempt.workspace
    if (!path || path === this.deps.directory || !this.exists(path)) return null
    const head = await landing()
    if (!head) return null
    try {
      const [unmerged, status] = await Promise.all([
        this.git(path, ["rev-list", "--count", "HEAD", `^${head}`]),
        this.git(path, ["status", "--porcelain"]),
      ])
      return {
        path,
        unmergedCommits: Number.parseInt(unmerged, 10) || 0,
        uncommitted: status.trim().length > 0,
      }
    } catch {
      return null
    }
  }

  private async reuse(
    plan: PlanRow,
    node: NodeRow | undefined,
    attempt: AttemptRow | undefined,
    head: () => Promise<string | null>,
  ): Promise<RecoveryReuse> {
    const artifact = (node ? (attempt?.artifact ?? node.artifact) : plan.artifact) ?? null
    const session = attempt ? await this.deps.host.session(attempt.session_id) : undefined
    return {
      artifact,
      artifactInLanding: artifact ? await this.inLanding(artifact, head) : null,
      checksPassed: artifact && node ? this.checksPassed(plan.id, node.task_id, artifact) : null,
      worktree: node ? await this.worktree(attempt, head) : null,
      worker: !attempt ? "none" : session ? "present" : "missing",
    }
  }

  private legalActions(
    plan: PlanRow,
    taskID: string | null,
    reason: string | null,
    extra: readonly string[],
  ) {
    const base = reason ? holdActions(reason) : ["reconcile", "cancel"]
    const wanted = [...new Set([...unblockingActions(base), ...extra])]
    return wanted.filter(
      (action) =>
        !planCommandProblem(plan.state, { action, ...(taskID ? { taskID } : {}) } as never),
    )
  }

  /**
   * Worker concerns that need a decision: the detector's findings no Architect decision covers,
   * and decided ones whose worker has answered since. They are live work, so they are listed
   * whether or not the plan is idle.
   */
  private async concernItems(head: () => Promise<string | null>): Promise<RecoveryItem[]> {
    const { store } = this.deps
    const found: RecoveryItem[] = []
    const project = store.repository.projectDirectory
    const { open, standing, decided } = store.read((db) => ({
      open: new Set(openConcerns(db, project).map((concern) => concern.concernID)),
      standing: openConcerns(db, project, { healthChecks: true }),
      decided: openConcerns(db, project, { decided: true, healthChecks: true }),
    }))
    const concerns = [...standing, ...decided].flatMap((concern) => {
      if (open.has(concern.concernID)) return [{ concern, answer: this.answerTo(concern) }]
      const answer = this.answerAfterDecision(concern)
      return answer ? [{ concern, answer }] : []
    })
    for (const { concern, answer } of concerns) {
      const plan = store.plan(concern.planID)
      const node = store.nodes(concern.planID).find((n) => n.task_id === concern.taskID)
      const task = store.repository.get(concern.taskID)
      if (!plan || !node || !task || store.repository.taskDisposition(concern.taskID)) continue
      const attempt = store.attempts(plan.id).find((a) => a.id === concern.attemptID)
      if (!legacyConcernWorkerActive(store, plan, concern.taskID, concern.attemptID)) continue
      const reuse = await this.reuse(plan, node, attempt, head)
      const title = taskTitle(task.proposal.objective)
      const reference = store.repository.referenceFor(concern.taskID) ?? null
      const shown = presentation({
        taskID: concern.taskID,
        title,
        state: node.state,
        reason: node.reason ?? null,
        ...(reference ? { reference } : {}),
      })
      found.push({
        // A new version of the concern or a new answer is a new decision; otherwise one notice.
        key: fingerprint({
          concernID: concern.concernID,
          version: concern.version,
          ...(answer ? { answer } : {}),
        }),
        kind: "worker-concern",
        planID: plan.id,
        taskID: concern.taskID,
        attemptID: concern.attemptID,
        reference,
        title,
        state: node.state,
        stateLabel: shown.label,
        explanation: null,
        reason: node.reason ?? null,
        holdFamily: null,
        ageMs: 0,
        actions: [
          ...this.legalActions(plan, concern.taskID, null, ["cancel", "amend-scope"]),
          // Finishing the task after a takeover, once the plan accepts that command.
          ...((availablePlanCommands(plan.state) as string[]).includes("takeover-submit")
            ? ["takeover-submit"]
            : []),
        ],
        reuse,
        recommendation: concernAdvice(concern),
        concern: {
          concernID: concern.concernID,
          version: concern.version,
          ruleID: concern.ruleID,
          line: concern.reason,
          boundary: concern.boundary,
        },
      })
    }
    return found
  }

  /**
   * The worker's newest answer that bears on an open concern: to a checkpoint about it, or to a
   * status request answered after it was recorded. The health check's own account is not news.
   */
  private answerTo(concern: OpenConcern): string | undefined {
    return this.answers(concern).find(
      ({ command, response }) =>
        command.concernID === concern.concernID ||
        (command.intent === "status" && response.createdAt >= concern.recordedAt),
    )?.response.responseID
  }

  /**
   * The answer to an Architect's or the runtime's checkpoint recorded after the decision on it.
   * An account of the first health check waits in the focused read instead.
   */
  private answerAfterDecision(concern: OpenConcern): string | undefined {
    const { store } = this.deps
    const answer = this.answers(concern).find(
      ({ command }) =>
        command.concernID === concern.concernID &&
        !(concern.ruleID === HEALTH_CHECK_RULE && command.requestedBy.role === "runtime"),
    )
    if (!answer) return undefined
    const [responded, decided] = store.read((db) => [
      db
        .query<{ sequence: number }, [string, string]>(
          `SELECT sequence FROM recovery_control_events
            WHERE project_directory=? AND kind='checkpoint-responded' AND record_id=?`,
        )
        .get(store.repository.projectDirectory, `${answer.command.requestID}:responded`),
      db
        .query<{ sequence: number }, [string, string, string]>(
          `SELECT max(e.sequence) AS sequence FROM recovery_concern_dispositions d
             JOIN recovery_control_events e ON e.project_directory=d.project_directory
              AND e.kind='concern-disposition' AND e.record_id=d.request_id
            WHERE d.project_directory=? AND d.concern_id=? AND e.attempt_id=?`,
        )
        .get(store.repository.projectDirectory, concern.concernID, concern.attemptID),
    ])
    return responded && responded.sequence > (decided?.sequence ?? 0)
      ? answer.response.responseID
      : undefined
  }

  /** The answered checkpoints of the concern's task, newest answer first. */
  private answers(concern: OpenConcern) {
    const { store } = this.deps
    return store
      .read((db) => readCheckpoints(db, store.repository.projectDirectory, concern.taskID))
      .flatMap(({ command, response }) => (response ? [{ command, response }] : []))
      .toSorted((a, b) => b.response.createdAt.localeCompare(a.response.createdAt))
  }

  /** The item's facts as its notice prints them, read when the notice is raised. */
  private brief(planID: string, taskID: string): string[] {
    const { store } = this.deps
    try {
      return store.read((db) =>
        renderRecoveryBrief(
          readRecoveryBrief(db, store.repository.projectDirectory, { planID, taskID }, Date.now()),
        ),
      )
    } catch (error) {
      // One task's unreadable record must not keep the other items from the Architect.
      return [`Recovery facts could not be read: ${String(error)}`]
    }
  }

  /**
   * One notice per first health check, as its own outbox row: the row's identity is the check's,
   * so ticks, reloads and later outcomes neither repeat nor replace it.
   */
  raiseHealthChecks(fence: number, concerns = this.lookedAt()): void {
    const { store, owner } = this.deps
    for (const concern of concerns) {
      const { taskID, concernID } = concern
      if (concernID !== healthConcernID(taskID) || concern.version !== 1) continue
      const id = fingerprint({ kind: HEALTH_CHECK_STATUS, concernID })
      if (store.outboxRowByID(id)) continue
      const plan = store.plan(concern.planID)
      if (!plan) continue
      if (
        store.repository.taskDisposition(taskID) ||
        !legacyConcernWorkerActive(store, plan, taskID, concern.attemptID)
      )
        continue
      const reference = store.repository.referenceFor(taskID) ?? null
      const payload = HealthCheckNotice.parse({
        status: HEALTH_CHECK_STATUS,
        planID: plan.id,
        version: plan.version,
        taskID,
        attemptID: concern.attemptID,
        concernID,
        reference,
        title: taskTitle(store.repository.get(taskID)!.proposal.objective),
        reason: concern.reason,
        brief: this.brief(plan.id, taskID),
      })
      const nativeMessageID = messageID()
      store.fenced(owner, fence, (db) => {
        db.query(
          "INSERT OR IGNORE INTO runner_outbox(id,plan_id,session_id,message_id,payload,state,resume,metadata,receipt) VALUES(?,?,?,?,?,'pending',1,?,NULL)",
        ).run(
          id,
          plan.id,
          plan.owner,
          nativeMessageID,
          JSON.stringify(payload),
          JSON.stringify({
            lazersKind: "runner-outcome",
            lazersProjectID: this.deps.projectID,
            lazersProjectDirectory: this.deps.directory,
            lazersPlanID: plan.id,
            lazersOutboxID: id,
            lazersMessageID: nativeMessageID,
            lazersSessionID: plan.owner,
            lazersStatus: HEALTH_CHECK_STATUS,
            lazersVersion: plan.version,
          }),
        )
        store.repository.changed()
      })
    }
  }

  /** Open concerns, first health checks included. */
  private lookedAt(): OpenConcern[] {
    const { store } = this.deps
    return store.read((db) =>
      openConcerns(db, store.repository.projectDirectory, { healthChecks: true }),
    )
  }

  /** Every item that needs an Architect decision now. Read-only. */
  async collect(): Promise<RecoveryItem[]> {
    const { store, directory } = this.deps
    // Git is only asked when a stale item needs it; an idle project runs no git at all.
    let landing: Promise<string | null> | undefined
    const head = () => (landing ??= this.git(directory, ["rev-parse", "HEAD"]).catch(() => null))
    const items: RecoveryItem[] = [...(await this.concernItems(head))]
    const heads = store.recoveryPlanHeads([...new Set([...STUCK_PLAN_STATES, ...OPEN_PLAN_STATES])])
    for (const entry of heads) {
      const idle = this.idleSince(entry.id)
      const stale = idle >= RECOVERY_STALE_MS
      if (!stale && !entry.failed_task) continue
      const plan = store.plan(entry.id)
      if (!plan) continue
      const nodes = store.nodes(plan.id)
      const attempts = store.attempts(plan.id)
      const latest = (taskID: string) => attempts.filter((a) => a.task_id === taskID).at(-1)
      const ageMs = Math.min(idle, Number.MAX_SAFE_INTEGER)

      const planKinds: Record<string, RecoveryKind> = {
        blocked: "held-plan",
        failed: "held-plan",
        accepted: "accepted-unintegrated",
        "cleanup-blocked": "cleanup-blocked",
        cancelling: "stuck-cancelling",
      }
      const planKind = planKinds[plan.state]
      const taskItems: RecoveryItem[] = []

      if (OPEN_PLAN_STATES.has(plan.state)) {
        for (const node of nodes) {
          const attempt = latest(node.task_id)
          const failed =
            node.state === "failed" ||
            node.state === "exhausted" ||
            (stale && node.state === "blocked" && attempt?.state === "failed")
          if (!failed || phaseOwnsNextAction(store, plan, node.task_id)) continue
          const task = store.repository.get(node.task_id)
          if (!task || store.repository.taskDisposition(node.task_id)) continue
          if (await this.live(attempt ? [attempt] : [])) continue
          const reason = node.reason ?? null
          const family = reason ? holdFamily(reason)?.name : undefined
          if (family === "native-input") continue
          const reuse = await this.reuse(plan, node, attempt, head)
          const actions = this.legalActions(plan, node.task_id, reason, [
            "retry",
            "resume",
            "cancel",
            ...(reuse.artifact ? ["verify-retained", "retained-repair"] : []),
            ...(reuse.artifactInLanding ? ["integrated"] : []),
          ])
          const title = taskTitle(task.proposal.objective)
          const reference = store.repository.referenceFor(node.task_id) ?? null
          const shown = presentation({
            taskID: node.task_id,
            title,
            state: node.state,
            reason,
            ...(reference ? { reference } : {}),
          })
          taskItems.push({
            key: fingerprint({
              planID: plan.id,
              taskID: node.task_id,
              state: node.state,
              reason,
              ...(attempt ? { inputID: attempt.message_id } : {}),
            }),
            kind: "failed-task",
            planID: plan.id,
            taskID: node.task_id,
            reference,
            title,
            state: node.state,
            stateLabel: shown.label,
            explanation: shown.explanation,
            reason,
            holdFamily: family ?? null,
            ageMs,
            actions,
            reuse,
            recommendation: recommend({
              kind: "failed-task",
              family,
              hasTask: true,
              reuse,
              actions,
            }),
          })
        }
      }

      let planItem: RecoveryItem | undefined
      const reason = plan.reason ?? null
      const family = reason ? holdFamily(reason)?.name : undefined
      if (
        stale &&
        planKind &&
        !phaseOwnsNextAction(store, plan) &&
        !planClosedByTaskDeliveries(store, plan) &&
        family !== "native-input" &&
        !(await this.live(attempts))
      ) {
        const reuse = await this.reuse(plan, undefined, undefined, head)
        const actions = this.legalActions(
          plan,
          null,
          reason,
          plan.state === "accepted" || plan.state === "cleanup-blocked"
            ? ["integrated", "reconcile", "cancel", "verify-retained"]
            : plan.state === "cancelling"
              ? ["reconcile"]
              : [],
        )
        const objective = (() => {
          try {
            return (JSON.parse(plan.body) as { objective?: string }).objective ?? plan.id
          } catch {
            return plan.id
          }
        })()
        planItem = {
          key: fingerprint({ planID: plan.id, taskID: null, state: plan.state, reason }),
          kind: planKind,
          planID: plan.id,
          taskID: null,
          reference: null,
          title: taskTitle(objective),
          state: plan.state,
          stateLabel: PLAN_STATE_WORD[plan.state] ?? plan.state,
          explanation: reason ? taskReasonView(reason, "waiting").text : null,
          reason,
          holdFamily: family ?? null,
          ageMs,
          actions,
          reuse,
          recommendation: recommend({ kind: planKind, family, hasTask: false, reuse, actions }),
        }
      }
      // A held plan whose failed tasks already name the decision lists the tasks; the plan item
      // stays so its own actions (run, cancel, schedule) are offered once.
      if (planItem) items.push(planItem)
      items.push(...taskItems)
    }
    return items
  }

  /** The open bundle for this project: the newest raised one, with its outbox state. */
  private latestBundle(sessionID?: string): {
    outboxID: string
    raisedAt: number
    keys: string[]
    generation: number
  } | null {
    const row = this.deps.store.read((db) =>
      db
        .query<{ payload: string }, [string, string, string | null]>(
          `SELECT t.payload FROM runner_transitions t JOIN runner_plans p ON ${planJoin(db, "runner_transitions", "t", "p.id")}
           WHERE p.project_directory=?1 AND t.event=?2 AND (?3 IS NULL OR EXISTS (SELECT 1 FROM runner_outbox o WHERE o.id=json_extract(t.payload,'$.outboxID') AND o.session_id=?3)) ORDER BY t.id DESC LIMIT 1`,
        )
        .get(this.deps.directory, RECOVERY_BUNDLE_EVENT, sessionID ?? null),
    )
    if (!row) return null
    const body = JSON.parse(row.payload) as {
      outboxID: string
      raisedAt: number
      keys: string[]
      generation: number
    }
    return body
  }

  /** Observable by the panels later: how many items wait and which bundle covers them. */
  async status(): Promise<RecoveryBundleStatus> {
    const items = await this.collect()
    const latest = this.latestBundle()
    const row = latest ? this.deps.store.outboxRowByID(latest.outboxID) : undefined
    return {
      items: items.length,
      open:
        latest && row
          ? {
              outboxID: row.id,
              state: row.state,
              raisedAt: latest.raisedAt,
              count: latest.keys.length,
            }
          : null,
    }
  }

  /** Whether a bundle that reached an Architect already carried this item. */
  private delivered(key: string): boolean {
    return this.deps.store.read((db) =>
      Boolean(
        db
          .query(
            `SELECT 1 FROM runner_transitions t
               JOIN runner_plans p ON ${planJoin(db, "runner_transitions", "t", "p.id")}
               JOIN runner_outbox o ON o.id=json_extract(t.payload,'$.outboxID')
              WHERE p.project_directory=? AND t.event=? AND o.state='delivered'
                AND EXISTS (SELECT 1 FROM json_each(t.payload,'$.keys') k WHERE k.value=?) LIMIT 1`,
          )
          .get(this.deps.directory, RECOVERY_BUNDLE_EVENT, key),
      ),
    )
  }

  /** Whether a delivered notice still waits unread; an inbox that cannot be read counts as unread. */
  private async unread(row: OutboxRow): Promise<boolean> {
    if (!this.deps.host.outcomeInbox) return false
    try {
      const inbox = await this.deps.host.outcomeInbox(row.session_id)
      return inbox.some((entry) => entry.id === row.message_id)
    } catch {
      return true
    }
  }

  /**
   * Hand the Architect one bundle when an item is not covered by the open one. Idempotent: the
   * outbox id is derived from the generation and content, so two reconcilers or a restart
   * insert the same row once.
   */
  async reconcile(fence: number): Promise<RecoveryBundle | undefined> {
    const { store, host, validArchitect, ensureArchitectOwner } = this.deps
    if (store.architectContactPaused()) return
    const groups = new Map<string, RecoveryItem[]>()
    const recipients = new Map<string, string | null>()
    const failures: unknown[] = []
    for (const item of await this.collect()) {
      const plan = store.plan(item.planID)
      if (
        !plan ||
        (item.kind === "accepted-unintegrated" && planClosedByTaskDeliveries(store, plan)) ||
        (item.kind === "worker-concern"
          ? !legacyConcernWorkerActive(store, plan, item.taskID, item.attemptID)
          : phaseOwnsNextAction(store, plan, item.taskID ?? undefined))
      )
        continue
      let recipient = recipients.get(plan.id)
      if (recipient === null) continue
      if (!recipient) {
        if (store.architectContactPaused()) return
        try {
          const bound = await host.session(plan.owner)
          if (!validArchitect(bound)) {
            const prior = this.latestBundle(plan.owner)
            if (
              prior &&
              this.deps.now() - prior.raisedAt < RECOVERY_RETRY_MS &&
              store.outboxRowByID(prior.outboxID)?.state === "superseded"
            )
              continue
          }
          const target = validArchitect(bound) ? bound : await ensureArchitectOwner(plan, bound)
          recipient = target.id
          recipients.set(plan.id, recipient)
        } catch (error) {
          failures.push(error)
          recipients.set(plan.id, null)
          continue
        }
      }
      const group = groups.get(recipient) ?? []
      group.push(item)
      groups.set(recipient, group)
    }
    let raised: RecoveryBundle | undefined
    for (const [recipient, items] of groups) {
      const bundle = await this.raiseForRecipient(fence, recipient, items)
      raised ??= bundle
    }
    if (failures.length) throw failures[0]
    return raised
  }

  private async raiseForRecipient(fence: number, recipient: string, collected: RecoveryItem[]) {
    const { store, now, owner } = this.deps
    const latest = this.latestBundle(recipient)
    const row = latest ? store.outboxRowByID(latest.outboxID) : undefined
    const unread = row?.state === "delivered" && (await this.unread(row))
    // An answer to a decided concern is told once; an open concern returns until it is decided.
    const open = new Set(
      store
        .read((db) => openConcerns(db, store.repository.projectDirectory))
        .map((concern) => concern.concernID),
    )
    const items = collected.filter(
      (item) =>
        !item.concern ||
        open.has(item.concern.concernID) ||
        (unread && latest!.keys.includes(item.key)) ||
        !this.delivered(item.key),
    )
    if (!items.length) return undefined
    const at = now()
    const covering =
      latest &&
      row &&
      (row.state === "pending" ||
        (row.state === "delivered" && at - latest.raisedAt < RECOVERY_REPRAISE_MS))
    const covered = new Set(covering ? latest.keys : [])
    if (items.every((item) => covered.has(item.key))) return undefined
    // A bundle that found no Architect is not retried every tick.
    if (latest && row?.state === "superseded" && at - latest.raisedAt < RECOVERY_RETRY_MS)
      return undefined

    const anchor = store.plan(items[0]!.planID)!
    const generation = (this.latestBundle()?.generation ?? 0) + 1
    const replaces = covering && row ? row.id : null
    // Read in full already, unless that notice is unread and about to be replaced.
    const read = covering && row.state === "delivered" && !unread
    const told = read ? items.filter((item) => covered.has(item.key)) : []
    for (const item of items)
      if (item.kind === "worker-concern" && item.taskID && !told.includes(item))
        item.brief = this.brief(item.planID, item.taskID)
    const bundle = RecoveryBundle.parse({
      status: RECOVERY_BUNDLE_STATUS,
      planID: anchor.id,
      version: anchor.version,
      raisedAt: at,
      generation,
      count: items.length,
      planIDs: [...new Set(items.map((item) => item.planID))],
      staleAfterMs: RECOVERY_STALE_MS,
      replaces,
      ...(told.length ? { told: told.map((item) => item.key) } : {}),
      items,
    })
    const id = fingerprint({
      kind: RECOVERY_BUNDLE_STATUS,
      projectDirectory: this.deps.directory,
      generation,
      keys: items.map((item) => item.key),
    })
    const nativeMessageID = messageID()
    const metadata = {
      lazersKind: "runner-outcome",
      lazersProjectID: this.deps.projectID,
      lazersProjectDirectory: this.deps.directory,
      lazersPlanID: anchor.id,
      lazersOutboxID: id,
      lazersMessageID: nativeMessageID,
      lazersSessionID: recipient,
      lazersStatus: RECOVERY_BUNDLE_STATUS,
      lazersVersion: anchor.version,
    }
    return store.fenced(owner, fence, () =>
      store.atomic((db) => {
        // Re-read inside the write: a second reconciler may have raised this generation.
        if (
          store.architectContactPaused() ||
          items.some((item) => {
            const current = store.plan(item.planID)
            return (
              !current ||
              current.owner !== recipient ||
              (item.kind === "accepted-unintegrated" &&
                planClosedByTaskDeliveries(store, current)) ||
              (item.kind === "worker-concern"
                ? !legacyConcernWorkerActive(store, current, item.taskID, item.attemptID)
                : phaseOwnsNextAction(store, current, item.taskID ?? undefined))
            )
          })
        )
          return
        const taken = this.latestBundle()
        if ((taken?.generation ?? 0) >= generation) return undefined
        if (replaces) {
          const current = store.outboxRowByID(replaces)
          if (
            current?.state === "pending" &&
            db
              .query(
                "UPDATE runner_outbox SET state=lz_runner_transition('outbox',state,'superseded') WHERE id=? AND state='pending'",
              )
              .run(replaces).changes
          )
            addOutboxReceipt(db, replaces, {
              kind: "superseded-by-recovery-bundle",
              byOutboxID: id,
            })
        }
        const inserted = db
          .query(
            "INSERT OR IGNORE INTO runner_outbox(id,plan_id,session_id,message_id,payload,state,resume,metadata,receipt) VALUES(?,?,?,?,?,'pending',1,?,NULL)",
          )
          .run(
            id,
            anchor.id,
            recipient,
            nativeMessageID,
            JSON.stringify(bundle),
            JSON.stringify(metadata),
          ).changes
        if (!inserted) return undefined
        store.record(anchor.id, null, RECOVERY_BUNDLE_EVENT, {
          outboxID: id,
          generation,
          raisedAt: at,
          count: items.length,
          keys: items.map((item) => item.key),
          planIDs: bundle.planIDs,
          sessionID: recipient,
          replaces,
        })
        store.repository.changed()
        return bundle
      }),
    )
  }
}

export function isRecoveryBundleRow(row: Pick<OutboxRow, "payload">): boolean {
  try {
    return (JSON.parse(row.payload) as { status?: unknown }).status === RECOVERY_BUNDLE_STATUS
  } catch {
    return false
  }
}

export function isHealthCheckRow(row: Pick<OutboxRow, "payload">): boolean {
  try {
    return (JSON.parse(row.payload) as { status?: unknown }).status === HEALTH_CHECK_STATUS
  } catch {
    return false
  }
}

const HealthCheckNotice = z.strictObject({
  status: z.literal(HEALTH_CHECK_STATUS),
  planID: z.string(),
  version: z.number().int().nonnegative(),
  taskID: z.string(),
  attemptID: z.string(),
  concernID: z.string(),
  reference: z.string().nullable(),
  title: z.string(),
  reason: z.string(),
  brief: z.array(z.string()),
})

/** A look at a running task after its first hour; nothing is asked for and nothing is stopped. */
export function healthCheckText(serialized: string): string {
  const notice = HealthCheckNotice.parse(JSON.parse(serialized))
  const marker = noticeMarker({
    kind: HEALTH_CHECK_STATUS,
    plan: notice.planID,
    v: notice.version,
    task: notice.taskID,
  })
  return [
    `LAZERS health check: ${notice.reference ?? `task ${notice.taskID}`} ${JSON.stringify(notice.title)}. ${notice.reason}, based on recorded start/resume and stop events. This is the first look, not an alarm: long work is often healthy. Check current activity in the brief; let work continue, or set a follow-up with lz-disposition-recovery-concern.`,
    ...(marker ? [marker] : []),
    `plan ${notice.planID} task ${notice.taskID} attempt ${notice.attemptID} concern ${notice.concernID}`,
    ...notice.brief.map((line) => `   ${line}`),
  ].join("\n")
}

function ago(ms: number) {
  const hours = ms / 3_600_000
  return hours < 48 ? `${Math.max(1, Math.round(hours))}h` : `${Math.round(hours / 24)}d`
}

/** The notice the Architect reads: the whole backlog, each item with its facts and advice. */
export function recoveryBundleText(serialized: string): string {
  const bundle = RecoveryBundle.parse(JSON.parse(serialized))
  const told = new Set(bundle.told)
  const running = bundle.items.filter((item) => item.kind === "worker-concern")
  const failed = bundle.items.filter((item) => item.kind === "failed-task")
  const waiting = bundle.items.filter(
    (item) => item.kind !== "worker-concern" && item.kind !== "failed-task",
  )
  const full = [...failed, ...running, ...waiting].filter((item) => !told.has(item.key))
  const listed = full
  const named = [...full.slice(listed.length), ...bundle.items.filter((i) => told.has(i.key))]
  const ref = (item: RecoveryItem) => item.reference ?? `plan ${item.planID.slice(0, 8)}`
  const lines = listed.flatMap((item, index) => {
    const reuse = [
      item.reuse.artifact
        ? `artifact ${item.reuse.artifact.slice(0, 8)} ${
            item.reuse.artifactInLanding === true
              ? "(already in the landing branch)"
              : item.reuse.artifactInLanding === false
                ? "(not in the landing branch)"
                : "(landing unknown)"
          }${item.reuse.checksPassed === true ? ", checks passed" : item.reuse.checksPassed === false ? ", checks failed" : ""}`
        : "no artifact",
      item.reuse.worktree
        ? `worktree ${item.reuse.worktree.unmergedCommits} unmerged commit(s)${item.reuse.worktree.uncommitted ? ", uncommitted edits" : ""}`
        : "no worktree",
      `worker ${item.reuse.worker}`,
    ].join("; ")
    return [
      `${index + 1}. ${ref(item)} ${JSON.stringify(item.title)} - ${item.stateLabel} (${item.kind}${item.holdFamily ? `, ${item.holdFamily}` : ""})${item.kind === "worker-concern" ? `, worker ${item.reuse.worker}` : item.kind === "failed-task" ? "" : `, idle ${ago(item.ageMs)}`}; plan ${item.planID}${item.taskID ? ` task ${item.taskID}` : ""}`,
      ...(item.concern
        ? [
            `   Concern ${item.concern.ruleID} ${item.concern.concernID} version ${item.concern.version}: ${item.concern.line}`,
          ]
        : []),
      ...(item.brief ?? []).map((line) => `   ${line}`),
      ...(item.explanation ? [`   Why: ${item.explanation}`] : []),
      ...(item.reason ? [`   Recorded: ${item.reason}`] : []),
      `   Reuse: ${reuse}`,
      `   Actions: ${item.actions.join(", ") || "none"}. Recommended: ${item.recommendation.action ?? "review"} - ${item.recommendation.because}`,
    ]
  })
  const marker = noticeMarker({
    kind: RECOVERY_BUNDLE_STATUS,
    plan: bundle.planID,
    v: bundle.version,
    gen: bundle.generation,
  })
  return [
    `LAZERS recovery bundle: ${[
      ...(failed.length ? [`${failed.length} failed task(s) need recovery or replanning`] : []),
      ...(running.length
        ? [
            `${running.length} task(s) not finished need an assessment; their workers were not stopped`,
          ]
        : []),
      ...(waiting.length
        ? [
            `${waiting.length} item(s) across ${new Set(waiting.map((item) => item.planID)).size} plan(s) have waited at least ${ago(bundle.staleAfterMs)} for a decision and nothing live is working on them`,
          ]
        : []),
    ].join("; ")}.`,
    ...(marker ? [marker] : []),
    ...(waiting.length || failed.length ? [runbook("recovery-bundle")] : []),
    ...(running.length ? [runbook("worker-concerns"), runbook("recovery-controls")] : []),
    ...(bundle.replaces ? ["This bundle replaces the earlier one; ignore the earlier list."] : []),
    "",
    ...lines,
    ...(named.length
      ? [
          `${named.length} more, identified only${told.size ? " (given in full before, or beyond this notice)" : ""}; inspect each with lz-inspect-plan (a worker-concern with lz-inspect-recovery) before acting:`,
          ...named.map(
            (item, index) =>
              `${listed.length + index + 1}. ${ref(item)} - ${item.stateLabel} (${item.kind}); plan ${item.planID}${item.taskID ? ` task ${item.taskID}` : ""}; actions: ${item.actions.join(", ") || "none"}`,
          ),
        ]
      : []),
    `bundle ${bundle.generation} raised ${new Date(bundle.raisedAt).toISOString()}`,
  ].join("\n")
}

/** Advice from the rule that fired, as it recorded it; the Architect decides. */
function concernAdvice(concern: {
  advice: { action: string; because: string } | null
}): z.infer<typeof RecoveryRecommendation> {
  // A concern recorded before rules carried advice has none; steering is the safe default.
  return (
    concern.advice ?? {
      action: "steer",
      because:
        "Check in with the worker (lz-checkpoint-recovery-worker), acknowledge to let it continue, or follow up later; if it keeps struggling after steering, request a handoff",
    }
  )
}
