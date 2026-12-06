import type { RunnerHost } from "../runner/host.ts"
import type { AttemptRow, RunnerStore } from "../runner/store.ts"
import { deliverCheckpoint } from "./checkpoint-delivery.ts"
import { accountRequestID, healthConcernID } from "./concern-id.ts"
import { readCheckpoints, type Checkpoint } from "./corrections.ts"
import { DETECTOR_ACTOR, isTakeoverAttempt, openConcerns, type OpenConcern } from "./detector.ts"
import type { HandoffStore } from "./handoff/store.ts"
import { canStruggle, SETTLED_NODE_STATES } from "./trajectory-facts.ts"

export type WorkerAccountsDeps = {
  store: RunnerStore
  handoff: HandoffStore
  host: Pick<RunnerHost, "session" | "steerWorker" | "steeredMessage">
  /** One task's failure; the others are still handled. */
  onError: (planID: string, taskID: string, error: unknown) => void
}

type RunningAttempt = Pick<AttemptRow, "id" | "plan_id" | "task_id" | "session_id" | "policy">
type SentRow = {
  row: number
  request_id: string
  plan_id: string
  task_id: string
  session: string
  message_id: string
  state: string
  node_state: string
}

/** The runtime's own requests; an Architect's checkpoint is its own business. */
const isAccountRequest = (checkpoint: Checkpoint) =>
  checkpoint.command.requestedBy.role === "runtime" && checkpoint.command.intent === "status"

/**
 * The worker's side of a concern: whether a checkpoint was seen, and one request for an account
 * per concern the detector raised. A request goes only to a working session and nothing waits on
 * its answer. Every decision reads stored rows, so ticks and reloads agree.
 */
export class WorkerAccounts {
  constructor(private readonly deps: WorkerAccountsDeps) {}

  private get project() {
    return this.deps.store.repository.projectDirectory
  }

  /** Record which sent checkpoints the worker has had in context. */
  async observe(): Promise<void> {
    const { host } = this.deps
    if (!host.steeredMessage) return
    let cursor = 0
    for (;;) {
      const rows = this.unseen(cursor)
      for (const row of rows) await this.observeOne(row, host.steeredMessage)
      if (rows.length < 64) return
      cursor = rows.at(-1)!.row
    }
  }

  /** Sent checkpoints with no observation, a page at a time. */
  private unseen(cursor: number): SentRow[] {
    return this.deps.store.read((db) =>
      db
        .query<SentRow, [string, number, string]>(
          `SELECT c.rowid AS row,c.request_id,c.plan_id,c.task_id,c.source_session_id AS session,
                  c.message_id,d.state,n.state AS node_state
             FROM recovery_checkpoint_commands c
             JOIN recovery_checkpoint_delivery d
               ON d.project_directory=c.project_directory AND d.request_id=c.request_id
             JOIN runner_nodes n ON n.plan_id=c.plan_id AND n.task_id=c.task_id
            WHERE c.project_directory=? AND c.rowid>? AND d.state<>'prepared'
              AND n.state NOT IN (SELECT value FROM json_each(?))
              AND NOT EXISTS (SELECT 1 FROM recovery_checkpoint_consumptions s
                WHERE s.project_directory=c.project_directory AND s.request_id=c.request_id)
            ORDER BY c.rowid LIMIT 64`,
        )
        .all(this.project, cursor, JSON.stringify([...SETTLED_NODE_STATES])),
    )
  }

  private async observeOne(row: SentRow, read: NonNullable<RunnerHost["steeredMessage"]>) {
    const { handoff } = this.deps
    if (!canStruggle(row.node_state)) return
    try {
      const found = await read(row.session, row.message_id)
      if (!found) return
      // The transcript settles a send whose reply was lost; it is never sent again.
      if (row.state === "unknown")
        handoff.finishCheckpointDelivery(
          row.request_id,
          row.message_id,
          true,
          "Observed in the worker's transcript.",
        )
      if (found.seen) handoff.recordCheckpointSeen(row.request_id, found.seen, DETECTOR_ACTOR)
    } catch (error) {
      this.deps.onError(row.plan_id, row.task_id, error)
    }
  }

  /** Ask each working worker with a new concern for its account. */
  async request(concerns = this.openConcerns()): Promise<void> {
    const { store, host } = this.deps
    if (!host.steerWorker) return
    for (const taskID of new Set(concerns.map((concern) => concern.taskID))) {
      const attempt = store.read((db) =>
        db
          .query<RunningAttempt, [string, string]>(
            `SELECT a.id,a.plan_id,a.task_id,a.session_id,a.policy FROM runner_task_phases phase
               JOIN runner_attempts a ON a.id=phase.operation_id AND a.session_id=phase.session_id
               JOIN runner_plans p ON p.id=a.plan_id
              WHERE phase.task_id=? AND phase.phase='implementation' AND p.project_directory=? AND p.state='running'
                AND json_extract(a.policy,'$.completionTool') IS NULL`,
          )
          .get(taskID, this.project),
      )
      if (!attempt || isTakeoverAttempt(attempt.policy)) continue
      if (store.repository.taskDisposition(taskID)) continue
      try {
        await this.requestFrom(
          attempt,
          concerns.filter(
            (concern) =>
              (concern.failingAttemptID ?? concern.attemptID) === attempt.id &&
              concern.taskID === taskID &&
              this.accountable(concern),
          ),
        )
      } catch (error) {
        this.deps.onError(attempt.plan_id, taskID, error)
      }
    }
  }

  private openConcerns(): OpenConcern[] {
    return this.deps.store.read((db) => openConcerns(db, this.project, { healthChecks: true }))
  }

  private async requestFrom(attempt: RunningAttempt, concerns: OpenConcern[]) {
    if (!concerns.length) return
    const { store, host, handoff } = this.deps
    const { checkpoints, takenOver } = store.read((db) => ({
      checkpoints: readCheckpoints(db, this.project, attempt.task_id).filter(isAccountRequest),
      takenOver: Boolean(
        db
          .query(
            "SELECT 1 FROM runner_takeovers WHERE attempt_id=? AND state IN ('notifying','awaiting-handoff','stopping')",
          )
          .get(attempt.id),
      ),
    }))
    if (takenOver) return
    const onAttempt = checkpoints.filter((c) => c.command.source.attemptID === attempt.id)
    const prepared = onAttempt.find((c) => c.delivery === "prepared")
    // One question at a time: a request the worker has not read yet already asks for it.
    if (!prepared && onAttempt.some((c) => c.seenAt === null && !c.response)) return
    const wanted = concerns.find(
      (concern) =>
        !checkpoints.some(
          (c) =>
            c.command.requestID === accountRequestID(concern.concernID) ||
            // An account given after the concern was recorded answers it too.
            (c.response && c.response.createdAt >= concern.recordedAt),
        ),
    )
    if (!prepared && !wanted) return
    const session = await host.session(attempt.session_id)
    // `steerWorker` never starts an idle worker, so asking one would wait for a turn nobody opens.
    if (!session || session.archived || !session.busy) return
    const requestID = prepared?.command.requestID ?? accountRequestID(wanted!.concernID)
    if (!prepared) {
      const receipt = handoff.prepareCheckpoint(
        {
          requestID,
          attemptID: attempt.id,
          concernID: wanted!.concernID,
          evidenceBoundary: wanted!.boundary,
          intent: "status",
        },
        DETECTOR_ACTOR,
      )
      if (receipt.status !== "recorded") return
    }
    await deliverCheckpoint(handoff, (input) => host.steerWorker!(input), requestID, DETECTOR_ACTOR)
  }

  /** A concern the runtime raised that wants the worker's view; `acknowledge` asks for nothing. */
  private accountable(concern: OpenConcern): boolean {
    return (
      concern.recordedBy === "runtime" &&
      (concern.concernID === healthConcernID(concern.taskID) ||
        (concern.advice !== null && concern.advice.action !== "acknowledge"))
    )
  }
}
