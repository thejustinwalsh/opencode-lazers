import type { Database } from "bun:sqlite"
import type { CommandInput } from "./schema.ts"
import { planIs } from "./identity-read.ts"
import type { NodeRow, PlanRow, RunnerStore } from "./store.ts"

/** The durable intent of a task-scoped cancel, recorded before any worker is stopped. */
const TASK_CANCEL_REQUESTED = "TASK_CANCEL_REQUESTED"
/** The intent's settlement: the target attempt and its node are cancelled. */
export const TASK_CANCEL_SETTLED = "TASK_CANCEL_SETTLED"

const ACTIVE_ATTEMPT_STATES = new Set(["preparing", "running", "verifying", "unknown"])

export type TaskCancelIntent = { attemptID: string; reason: string | null; caller: string }

/**
 * The unsettled task-scoped cancel of a task's latest attempt. While it is pending the scheduler
 * stops and settles that attempt instead of advancing it, and nothing resumes it automatically.
 * A later attempt (an explicit retry) is not covered by an earlier intent.
 */
export function pendingTaskCancel(
  store: RunnerStore,
  planID: string,
  taskID: string,
): TaskCancelIntent | undefined {
  return store.read((db) => pendingTaskCancelIn(db, planID, taskID))
}

export function pendingTaskCancelIn(
  db: Database,
  planID: string,
  taskID: string,
): TaskCancelIntent | undefined {
  const entry = db
    .query<{ event: string; payload: string }, [string, string]>(
      `SELECT event,payload FROM runner_transitions WHERE ${planIs(db, "runner_transitions")} AND task_id=?
     AND event IN ('TASK_CANCEL_REQUESTED','TASK_CANCEL_SETTLED') ORDER BY id DESC LIMIT 1`,
    )
    .get(planID, taskID)
  if (entry?.event !== TASK_CANCEL_REQUESTED) return undefined
  const intent = JSON.parse(entry.payload) as Partial<TaskCancelIntent>
  const latest = db
    .query<{ id: string }, [string, string]>(
      "SELECT id FROM runner_attempts WHERE plan_id=? AND task_id=? ORDER BY started_at DESC,number DESC LIMIT 1",
    )
    .get(planID, taskID)
  if (!intent.attemptID || latest?.id !== intent.attemptID) return undefined
  return {
    attemptID: intent.attemptID,
    reason: intent.reason ?? null,
    caller: intent.caller ?? "",
  }
}

/** States a node leaves only by an explicit retry, resume or repair: each exit opens a new epoch. */
const SETTLED_NODE_STATES = ["accepted", "incorporated", "cancelled", "failed", "exhausted"]

/**
 * Nodes as plan work reads them: plan-step decisions, cancelled-dependency edges, finish order,
 * shared-source disclosure and adoption order all classify cancellation here. A cancelled task is
 * dropped work only when a task or whole-plan cancellation was requested in its current epoch,
 * since it last left a settled state. A reservation the runtime released while its plan was held
 * is also `cancelled`, yet it is unfinished work the Architect recovers: it keeps its dependency
 * edges and holds the plan instead of letting it finish without the task or cancel itself.
 */
export function planWorkNodes(store: RunnerStore, planID: string): NodeRow[] {
  const nodes = store.nodes(planID)
  if (!nodes.some((node) => node.state === "cancelled")) return nodes
  const requested = store.read((db) => {
    const plan = planIs(db, "runner_transitions", undefined, "?2")
    const settled = SETTLED_NODE_STATES.map((state) => `'${state}'`).join(",")
    const query = db.query<{ requested: number }, [string, string]>(
      `WITH latest AS (
         SELECT COALESCE(MAX(id),9007199254740991) AS id FROM runner_transitions
         WHERE ${plan} AND task_id=?1 AND event='CANCEL'),
       epoch AS (
         SELECT COALESCE(MAX(t.id),0) AS id FROM runner_transitions t,latest
         WHERE ${planIs(db, "runner_transitions", "t", "?2")} AND t.task_id=?1 AND t.id<latest.id
           AND json_valid(t.payload) AND json_extract(t.payload,'$.from') IN (${settled}))
       SELECT EXISTS(
         SELECT 1 FROM runner_transitions r,latest,epoch
         WHERE ${planIs(db, "runner_transitions", "r", "?2")} AND r.id>epoch.id
           AND ((r.task_id=?1 AND r.event='${TASK_CANCEL_REQUESTED}' AND r.id<latest.id)
             OR (r.task_id IS NULL AND r.event='CANCEL_REQUESTED'))) AS requested`,
    )
    return new Set(
      nodes
        .filter((node) => node.state === "cancelled" && query.get(node.task_id, planID)?.requested)
        .map((node) => node.task_id),
    )
  })
  return nodes.map((node) =>
    node.state !== "cancelled" || requested.has(node.task_id)
      ? node
      : { ...node, state: "blocked", reason: node.reason ?? "cancelled" },
  )
}

/**
 * `cancel` with a taskID, in the command's transaction: it cancels that one task and leaves the
 * plan, its other tasks and their workers running. The intent is recorded first; a task without
 * an active attempt is cancelled now, and an active attempt (worker or takeover) is stopped and
 * settled by the scheduler through `Cancellation.cancelTaskAttempt`. Its worktree is preserved.
 */
export function requestTaskCancel(
  db: Database,
  store: RunnerStore,
  plan: PlanRow,
  command: Pick<CommandInput, "taskID" | "attemptID" | "reason">,
  caller: string,
  cancelTakeovers: (taskID: string, reason: string) => void,
) {
  const taskID = command.taskID!
  if (plan.state !== "running" && plan.state !== "blocked")
    throw new Error(
      `Plan is ${plan.state}; a task-scoped cancel needs a running or blocked plan. Omit taskID to cancel the whole plan.`,
    )
  const node = store.nodes(plan.id).find((candidate) => candidate.task_id === taskID)
  if (!node) throw new Error(`Task ${taskID} is not part of this plan`)
  if (["accepted", "incorporated", "cancelled"].includes(node.state))
    throw new Error(`Task ${taskID} is already ${node.state}; there is nothing to cancel`)
  const latest = store
    .attempts(plan.id)
    .filter((attempt) => attempt.task_id === taskID)
    .at(-1)
  if (command.attemptID && command.attemptID !== latest?.id)
    throw new Error("Command attemptID does not match the exact latest task attempt")
  const active = latest && ACTIVE_ATTEMPT_STATES.has(latest.state) ? latest : undefined
  const reason = command.reason ?? "Task cancellation requested"
  store.record(plan.id, taskID, TASK_CANCEL_REQUESTED, {
    caller,
    reason,
    attemptID: active?.id ?? null,
  })
  cancelTakeovers(taskID, reason)
  if (!active) {
    if (plan.state === "blocked" && node.reason && plan.reason === node.reason) {
      db.query(
        "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'running'),reason=NULL,version=version+1 WHERE id=?",
      ).run(plan.id)
      store.record(plan.id, taskID, "CANCELLED_TASK_HOLD_RELEASED", { previousReason: plan.reason })
    }
    store.move(plan.id, taskID, "CANCEL")
    store.record(plan.id, taskID, TASK_CANCEL_SETTLED, { attemptID: null })
  }
  // In-flight scheduler steps and commands read the plan version: they re-read this intent.
  db.query("UPDATE runner_plans SET version=version+1 WHERE id=?").run(plan.id)
  return {
    status: "cancelling",
    scope: "task",
    taskID,
    attemptID: active?.id ?? null,
    version: store.plan(plan.id)!.version,
  }
}
