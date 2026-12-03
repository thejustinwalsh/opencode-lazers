import { taskPhaseAction } from "./lifecycle-machines.ts"
import { IntegrationReviewStore } from "./integration-review/store.ts"
import { reviewTurnUnsettled } from "./integration-review/execution.ts"
import { taskPhase, phaseOwnsNextAction, queueWaitHasPhaseOwner } from "./task-phase.ts"
import { prepareColdDispatch } from "./cold-dispatch.ts"
import { planWorkSettled } from "./plan-machine.ts"
import { planWorkNodes } from "./task-cancel.ts"
import type { ArchitectOwnership } from "./architect-ownership.ts"
import type { ArchitectRenewal } from "./architect-renewal.ts"
import type { HostSession } from "./host.ts"
import { hostMessageByID } from "./host-reads.ts"
import type { PlanRow, OutboxRow } from "./store.ts"
import { addOutboxReceipt, RENEWAL_SUCCESSOR_REFUSED } from "./store.ts"
import { coalescedOutcomeText } from "./outcome.ts"
import { Delivery, guidanceLedgerFor } from "../guidance/index.ts"
import { isOwnedOutcomeTranscript, isOwnedQueuedOutcome, parseOutcomeOwnership } from "./inbox.ts"
import type { OutcomeOwnership } from "./inbox.ts"
import { sameProject } from "../project-key.ts"
import { outcomeStream, outcomeTaskIDs, partitionOutcomeRows } from "./outcome-streams.ts"

import type { TaskRuntime } from "./runtime.ts"
import { errorText, messageID } from "./runtime-helpers.ts"
import {
  HEALTH_CHECK_STATUS,
  RECOVERY_BUNDLE_STATUS,
  isHealthCheckRow,
  isRecoveryBundleRow,
} from "./recovery-bundle.ts"

/** Notices a later outcome does not answer: they stay until they are delivered. */
const STANDING_STATUSES: ReadonlySet<unknown> = new Set([
  "architect-handoff",
  "queue-review",
  "retained-verification-failed",
  RECOVERY_BUNDLE_STATUS,
  HEALTH_CHECK_STATUS,
  "integration-review",
])

type DeliveryBatch = {
  retry: boolean
  coldRows: Set<string>
  renewed: boolean
  freshStreamContexts: Map<string, string>
  sessions: Map<string, OutboxRow[]>
}

function addSessionRows(batch: DeliveryBatch, sessionID: string, rows: OutboxRow[]) {
  if (rows.length)
    batch.sessions.set(sessionID, [...(batch.sessions.get(sessionID) ?? []), ...rows])
}

function pendingPlanGroups(rows: Iterable<OutboxRow>) {
  const groups = new Map<string, OutboxRow[]>()
  for (const message of rows) {
    const group = groups.get(message.plan_id) ?? []
    group.push(message)
    groups.set(message.plan_id, group)
  }
  return groups.values()
}

function replaceable(row: OutboxRow) {
  try {
    return !STANDING_STATUSES.has((JSON.parse(row.payload) as { status?: unknown }).status)
  } catch {
    return false
  }
}

/**
 * Outcome delivery keeps at most one pending LAZERS notice in an Architect's
 * OpenCode inbox. OpenCode delivers one queued input per idle transition, so every
 * extra notice is another model turn. All notices pending for a session are
 * merged into one that states the latest outcome of each plan; the notices it
 * replaces are cancelled.
 *
 * A notice is `pending` until it is in the session inbox, then `delivered`.
 * It is `superseded` when a newer outcome for the same plan replaces it before it
 * is sent. Consumption is not tracked.
 */
export class OutcomeDelivery {
  constructor(
    private readonly runtime: {
      now: () => number
      directory: TaskRuntime["directory"]
      ensureArchitectOwner: ArchitectOwnership["ensureArchitectOwner"]
      architectRoute: ArchitectOwnership["architectRoute"]
      architectRouteForPlan: ArchitectOwnership["architectRouteForPlan"]
      createArchitectStream: ArchitectOwnership["createArchitectStream"]
      adoptArchitectOwner: ArchitectOwnership["adoptArchitectOwner"]
      recordArchitectRoute: ArchitectOwnership["recordArchitectRoute"]
      considerArchitectRenewal: ArchitectRenewal["considerArchitectRenewal"]
      host: TaskRuntime["host"]
      owner: TaskRuntime["owner"]
      projectID: TaskRuntime["projectID"]
      reconcilePlan: TaskRuntime["reconcilePlan"]
      store: TaskRuntime["store"]
      validArchitect: TaskRuntime["validArchitect"]
    },
  ) {}

  ownership(message: OutboxRow): OutcomeOwnership | undefined {
    const ownership = parseOutcomeOwnership(message.metadata ? JSON.parse(message.metadata) : null)
    if (
      !ownership ||
      ownership.lazersOutboxID !== message.id ||
      ownership.lazersPlanID !== message.plan_id ||
      ownership.lazersMessageID !== message.message_id ||
      ownership.lazersSessionID !== message.session_id
    )
      return undefined
    return ownership
  }

  private createOwnership(message: OutboxRow, sessionID: string): OutcomeOwnership {
    const payload = JSON.parse(message.payload) as { status?: unknown; version?: unknown }
    return {
      lazersKind: "runner-outcome",
      lazersProjectID: this.runtime.projectID,
      lazersProjectDirectory: this.runtime.directory,
      lazersPlanID: message.plan_id,
      lazersOutboxID: message.id,
      lazersMessageID: message.message_id,
      lazersSessionID: sessionID,
      lazersStatus: typeof payload.status === "string" ? payload.status : "update",
      lazersVersion: typeof payload.version === "number" ? payload.version : 0,
    }
  }

  /** Concise seed for a newly created stream; full contracts remain behind lz-get-task. */
  private freshArchitectStreamContext(plan: PlanRow, taskIDs: readonly string[]) {
    const nodes = new Map(this.runtime.store.nodes(plan.id).map((node) => [node.task_id, node]))
    const tasks = taskIDs.map((taskID) => {
      const task = this.runtime.store.repository.get(taskID)
      const node = nodes.get(taskID)
      const attemptID = this.runtime.store.latestAttemptID(plan.id, taskID)
      const attempt = attemptID ? this.runtime.store.attempt(attemptID) : undefined
      const objective = task?.proposal.objective.replace(/\s+/g, " ").trim().slice(0, 240)
      return [
        `- ${taskID}: ${objective || "read the current task contract"}`,
        `node=${node?.state ?? "unknown"}${node?.reason ? ` (${node.reason.slice(0, 160)})` : ""}`,
        attempt
          ? `attempt=${attempt.number} worker=${attempt.session_id} workspace=${attempt.workspace}`
          : "attempt=none",
      ].join(" · ")
    })
    return [
      "LAZERS fresh Architect stream",
      "Work only on the listed task stream. Use lz-get-task for each full contract and lz-inspect-plan for dependencies.",
      ...tasks,
    ].join("\n")
  }

  /** Move a pending notice to its next state; false when another writer already did. */
  outcomeState(
    message: OutboxRow,
    state: "delivered" | "superseded",
    receipt: unknown,
    event: string,
    fence: number,
  ) {
    return this.runtime.store.fenced(this.runtime.owner, fence, (db) => {
      const changed = db
        .query(
          "UPDATE runner_outbox SET state=lz_runner_transition('outbox',state,?) WHERE id=? AND state='pending'",
        )
        .run(state, message.id).changes
      if (changed) {
        addOutboxReceipt(db, message.id, receipt)
        this.runtime.store.record(message.plan_id, null, event, {
          outboxID: message.id,
          messageID: message.message_id,
          to: state,
          receipt,
        })
        this.runtime.store.repository.changed()
      }
      return changed === 1
    })
  }

  private reviewDecisionBound(row: OutboxRow, sessionID: string) {
    const payload = JSON.parse(row.payload)
    if (payload.status !== "integration-review") return false
    return this.runtime.store.read((db) =>
      Boolean(
        db
          .query(
            `SELECT 1 FROM runner_integration_reviews r
             WHERE r.id=? AND r.plan_id=? AND r.round=? AND r.state=?
               AND NOT EXISTS (SELECT 1 FROM json_each(r.task_ids_json) t WHERE NOT EXISTS
                 (SELECT 1 FROM runner_task_phases a WHERE a.task_id=t.value AND a.operation_id=r.id
                   AND a.phase=CASE r.state WHEN 'stopped' THEN 'auditWaiting' ELSE 'decision' END
                   AND a.session_id=?))`,
          )
          .get(payload.reviewID, row.plan_id, payload.round, payload.state, sessionID),
      ),
    )
  }

  /** Where a notice stands in the native inbox or transcript. Read-only. */
  async outcomeObservation(
    message: OutboxRow,
    sessionID: string,
    ownership?: OutcomeOwnership,
  ): Promise<"queued" | "consumed" | "missing" | "unowned"> {
    // Older injected hosts used by recovery fixtures do not have the pinned
    // inbox API. They can still prove an exact transcript ID, but cannot prove
    // that an absent message was cancelled or consumed.
    if (!this.runtime.host.outcomeInbox) {
      const transcript = await hostMessageByID(this.runtime.host, sessionID, message.message_id)
      if (!transcript) return "missing"
      if (ownership) return isOwnedOutcomeTranscript(transcript, ownership) ? "consumed" : "unowned"
      return transcript.type === "synthetic" ? "consumed" : "unowned"
    }
    const inbox = await this.runtime.host.outcomeInbox(sessionID)
    const entry = inbox.find((item) => item.id === message.message_id)
    if (entry) {
      if (ownership && isOwnedQueuedOutcome(entry, ownership)) return "queued"
      return "unowned"
    }
    const transcript = await hostMessageByID(this.runtime.host, sessionID, message.message_id)
    if (!transcript) return "missing"
    if (ownership) return isOwnedOutcomeTranscript(transcript, ownership) ? "consumed" : "unowned"
    return transcript.type === "synthetic" ? "consumed" : "unowned"
  }

  /**
   * The pending notices of one plan that still say something. A later outcome
   * replaces an earlier one; handoffs, queue reviews and holds are decisions
   * that a later outcome does not answer, so they stay.
   */
  private obsoleteReviewReminder(
    plan: PlanRow,
    payload: Record<string, unknown>,
    recipient: string,
  ) {
    const { store } = this.runtime
    if (payload.status === "recovery-bundle" && Array.isArray(payload.items))
      return payload.items.some((item) => {
        if (typeof item.planID !== "string") return false
        const current = store.plan(item.planID)
        return (
          !current ||
          current.owner !== recipient ||
          phaseOwnsNextAction(store, current, item.taskID ?? undefined)
        )
      })
    if (payload.status === HEALTH_CHECK_STATUS && typeof payload.taskID === "string")
      return phaseOwnsNextAction(store, plan, payload.taskID)
    if (payload.status === "queue-review" && Array.isArray(payload.waiting))
      return payload.waiting.some((wait) => {
        const current = store.plan(wait.planID)
        return (
          current &&
          (queueWaitHasPhaseOwner(store, wait) ||
            (wait.state !== "running" && phaseOwnsNextAction(store, current)))
        )
      })
    if (payload.status === "blocked" && plan.state === "blocked" && plan.wait_context)
      return phaseOwnsNextAction(store, plan)
    if (!["task-accepted", "accepted", "cleanup-blocked"].includes(String(payload.status)))
      return false
    return phaseOwnsNextAction(
      store,
      plan,
      typeof payload.taskID === "string" ? payload.taskID : undefined,
    )
  }

  private async currentRows(ordered: OutboxRow[], plan: PlanRow, fence: number) {
    const current: OutboxRow[] = []
    for (const [index, message] of ordered.entries()) {
      let older: Record<string, unknown>
      try {
        older = JSON.parse(message.payload) as Record<string, unknown>
      } catch {
        continue
      }
      if (this.obsoleteReviewReminder(plan, older, message.session_id)) {
        this.outcomeState(
          message,
          "superseded",
          { kind: "review-owns-next-action" },
          "OUTCOME_SUPERSEDED",
          fence,
        )
        continue
      }
      // Once all task artifacts are accepted the next actionable outcome is
      // the combined result. Async checks must not publish a redundant task
      // handoff merely because that result requires another tick.
      if (
        older.status === "task-accepted" &&
        plan.state === "running" &&
        planWorkSettled(planWorkNodes(this.runtime.store, plan.id))
      )
        continue
      const replacement = STANDING_STATUSES.has(older.status)
        ? undefined
        : ordered.slice(index + 1).findLast((candidate) => {
            const next = JSON.parse(candidate.payload)
            if (STANDING_STATUSES.has(next.status)) return false
            // Current outcomes include the whole accepted-artifact review set.
            // Legacy partial notices cannot suppress a different actionable result.
            if (older.status === "task-accepted")
              return (
                (Array.isArray(next.reviewableTasks) &&
                  next.reviewableTasks.some(
                    (task: { taskID?: string; artifact?: string }) =>
                      task.taskID === older.taskID && task.artifact === older.artifact,
                  )) ||
                (next.status === "task-accepted" &&
                  next.taskID === older.taskID &&
                  next.artifact === older.artifact) ||
                (["accepted", "integrated"].includes(next.status) &&
                  typeof next.artifact === "string")
              )
            return next.status !== "task-accepted" || Boolean(next.currentPlan)
          })
      if (replacement)
        this.outcomeState(
          message,
          "superseded",
          { kind: "superseded-before-native-admission", byOutboxID: replacement.id },
          "OUTCOME_SUPERSEDED",
          fence,
        )
      else current.push(message)
    }
    return current
  }

  /** The live Architect for a plan, replacing a lost one; undefined leaves the notices queued. */
  private async architect(plan: PlanRow) {
    const current = await this.runtime.host.session(plan.owner)
    if (this.runtime.validArchitect(current)) return current
    try {
      return await this.runtime.ensureArchitectOwner(plan, current)
    } catch {
      return undefined
    }
  }

  /** Point queued notices at the plan's current Architect; native message IDs are global. */
  private retarget(rows: OutboxRow[], sessionID: string) {
    return rows.flatMap((row) => {
      if (row.session_id === sessionID) return [row]
      const replacementID = messageID()
      const prior = this.ownership(row) ?? this.createOwnership(row, row.session_id)
      const next = { ...prior, lazersSessionID: sessionID, lazersMessageID: replacementID }
      const metadata = JSON.stringify(next)
      const moved = this.runtime.store.retargetOutbox({
        id: row.id,
        expectedState: "pending",
        sessionID,
        messageID: replacementID,
        metadata,
        receipt: {
          kind: "owner-retargeted-queued-notice",
          fromSessionID: row.session_id,
          toSessionID: sessionID,
          previousMessageID: row.message_id,
        },
      })
      return moved ? [{ ...row, session_id: sessionID, message_id: replacementID, metadata }] : []
    })
  }

  /** Rows a queued native notice already summarizes, itself included. */
  private summarized(row: OutboxRow) {
    const ids = new Set([row.id, ...this.runtime.store.coalescedOutboxIDs(row.id)])
    return [...ids].flatMap((id) => this.runtime.store.outboxRowByID(id) ?? [])
  }

  /** A held notice is visible on its plan, once per distinct cause, never silent. */
  private hold(rows: OutboxRow[], event: string, detail: Record<string, unknown>, fence: number) {
    for (const planID of new Set(rows.map((row) => row.plan_id)))
      this.runtime.store.fenced(this.runtime.owner, fence, () =>
        this.runtime.store.recordOnce(planID, null, event, detail),
      )
  }

  /**
   * After an owner change, this ledger's notices still queued in the plan's former
   * sessions would cost a stray turn there. Cancel them; never block the new owner.
   */
  private async retireOldSessions(sessionID: string, rows: OutboxRow[], fence: number) {
    const host = this.runtime.host
    const old = this.runtime.store.deliveredOutsideSession(
      [...new Set(rows.map((row) => row.plan_id))],
      sessionID,
    )
    const bySession = new Map<string, OutboxRow[]>()
    for (const row of old)
      bySession.set(row.session_id, [...(bySession.get(row.session_id) ?? []), row])
    for (const [oldSession, oldRows] of bySession) {
      let queued: Awaited<ReturnType<NonNullable<typeof host.outcomeInbox>>>
      try {
        queued = host.outcomeInbox ? await host.outcomeInbox(oldSession) : []
      } catch (error) {
        this.hold(
          oldRows,
          "OUTCOME_OLD_INBOX_UNREADABLE",
          { sessionID: oldSession, error: errorText(error).slice(0, 300) },
          fence,
        )
        continue
      }
      for (const row of oldRows) {
        if (this.reviewDecisionBound(row, oldSession)) continue
        const ownership = this.ownership(row)
        const entry = queued.find((item) => item.id === row.message_id)
        let cancelled = false
        if (
          entry &&
          ownership &&
          sameProject(ownership.lazersProjectID, this.runtime.projectID) &&
          ownership.lazersProjectDirectory === this.runtime.directory &&
          isOwnedQueuedOutcome(entry, ownership)
        ) {
          if (!host.cancelOutcome) continue
          try {
            await host.cancelOutcome({
              sessionID: oldSession,
              inboxID: row.message_id,
              ownership,
            })
            cancelled = true
          } catch {
            // Consumed or cancelled meanwhile; it is listed again if it is still queued.
            continue
          }
        } else if (entry) continue // A lookalike is not ours to cancel.
        this.runtime.store.noteOutboxReceipt(row.id, {
          kind: "retired-session-cleaned",
          sessionID: oldSession,
          cancelled,
        })
      }
    }
  }

  /**
   * Merge a session's pending notices into one inbox item and cancel the ones it replaces.
   * Returns true when notices stay pending and delivery should be retried soon.
   */
  private async deliverSession(
    sessionID: string,
    pendingRows: OutboxRow[],
    fence: number,
    coldRows: Set<string>,
    freshStreamContext?: string,
  ): Promise<boolean> {
    const host = this.runtime.host
    let rows = pendingRows
    let carrier = rows.toSorted((a, b) => a.sequence - b.sequence).at(-1)!
    let queued: Awaited<ReturnType<NonNullable<typeof host.outcomeInbox>>>
    try {
      queued = host.outcomeInbox ? await host.outcomeInbox(sessionID) : []
    } catch (error) {
      // An unreadable inbox only costs the cancellations: the notice is still sent.
      queued = []
      this.hold(
        pendingRows,
        "OUTCOME_INBOX_UNREADABLE",
        { sessionID, error: errorText(error).slice(0, 300) },
        fence,
      )
    }
    // Only queued notices that this ledger sent are ours to replace; a lookalike
    // without a durable row, or with different ownership, is left alone.
    const stale = queued.flatMap((entry) => {
      const row = this.runtime.store.outboxRowByMessage(sessionID, entry.id)
      const ownership = row && this.ownership(row)
      return row &&
        ownership &&
        sameProject(ownership.lazersProjectID, this.runtime.projectID) &&
        ownership.lazersProjectDirectory === this.runtime.directory &&
        isOwnedQueuedOutcome(entry, ownership)
        ? [{ id: entry.id, ownership, row }]
        : []
    })

    if (stale.some((entry) => entry.id === carrier.message_id)) {
      // An earlier send landed before its result was recorded.
      for (const row of rows)
        this.outcomeState(
          row,
          "delivered",
          { kind: "native-inbox-observed", sessionID },
          "OUTCOME_HOST_DELIVERED",
          fence,
        )
      return false
    }

    // What a notice about to be replaced last told each plan.
    const earlier = new Map<string, OutboxRow>()
    // Unread notices that no outcome answers are restated beside the new ones. A recovery bundle
    // lists everything, so only the newest is, and none when a new one replaces it.
    const standing = new Map<string, OutboxRow>()
    for (const row of stale.flatMap((entry) => this.summarized(entry.row))) {
      if (isRecoveryBundleRow(row)) {
        const known = standing.get(RECOVERY_BUNDLE_STATUS)
        if (!rows.some(isRecoveryBundleRow) && (known?.sequence ?? 0) < row.sequence)
          standing.set(RECOVERY_BUNDLE_STATUS, row)
        continue
      }
      if (isHealthCheckRow(row)) {
        standing.set(row.id, row)
        continue
      }
      const best = earlier.get(row.plan_id)
      if (
        !best ||
        row.version > best.version ||
        (row.version === best.version && row.sequence > best.sequence)
      )
        earlier.set(row.plan_id, row)
    }
    // A pending notice older than what the Architect was already told about its
    // plan is a late arrival; it must not replace the newer outcome.
    const pending: OutboxRow[] = []
    for (const row of rows) {
      const told = earlier.get(row.plan_id)
      if (told && told.version > row.version && replaceable(row) && replaceable(told))
        this.outcomeState(
          row,
          "superseded",
          { kind: "older-than-queued-outcome", byOutboxID: told.id },
          "OUTCOME_SUPERSEDED",
          fence,
        )
      else pending.push(row)
    }
    if (!pending.length) return false
    rows = pending
    carrier = rows.toSorted((a, b) => a.sequence - b.sequence).at(-1)!
    const pendingPlans = new Set(rows.map((row) => row.plan_id))
    // A plan with a pending notice supersedes what the replaced notices said about it.
    const summary = [
      ...[...standing.values()].filter((row) => !rows.some((own) => own.id === row.id)),
      ...[...earlier.values()].filter((row) => !pendingPlans.has(row.plan_id)),
      ...rows,
    ].toSorted((a, b) => a.sequence - b.sequence)
    const carried = new Set([...summary.map((row) => row.id), ...rows.map((row) => row.id)])

    // The pause may be set while this tick is already delivering: check again at the send.
    if (this.runtime.store.architectContactPaused()) return false
    const ownership = this.ownership(carrier) ?? this.createOwnership(carrier, sessionID)
    const ledger = guidanceLedgerFor(this.runtime.store.repository)
    if (this.runtime.host.messages)
      await ledger.refreshNativeBoundary(this.runtime.host.messages, sessionID)
    const guidance = new Delivery(sessionID, ledger)
    try {
      const dispatch = await prepareColdDispatch(
        this.runtime.store,
        host,
        sessionID,
        carrier.message_id,
        rows.some((row) => coldRows.has(row.id))
          ? (session) =>
              session.agent === "architect" &&
              !this.runtime.store.architectContactPaused() &&
              rows.every(
                (row) =>
                  (!coldRows.has(row.id) ||
                    this.runtime.store.plan(row.plan_id)?.owner === session.id ||
                    this.reviewDecisionBound(row, session.id)) &&
                  this.runtime.store.outboxRowByMessage(session.id, row.message_id)?.state ===
                    "pending",
              )
          : undefined,
        this.runtime.now,
      )
      if (dispatch === "wait") return true
      if (dispatch === "failed") {
        this.hold(
          rows,
          "OUTCOME_COMPACTION_FAILED",
          {
            sessionID,
            messageID: carrier.message_id,
            reason:
              "Inspect the failed native compaction. Archive the unavailable Architect to deliver the pending brief to a replacement, or resume the existing session to refresh its cache.",
          },
          fence,
        )
        return true
      }
      if (this.runtime.store.architectContactPaused()) return false
      if (
        rows.some((row) => {
          const payload = JSON.parse(row.payload)
          const plan = this.runtime.store.plan(row.plan_id)
          return (
            !plan ||
            this.obsoleteReviewReminder(plan, payload, sessionID) ||
            (payload.status === "integration-review" && !this.reviewDecisionBound(row, sessionID))
          )
        })
      )
        return true
      if (dispatch === "compacted") {
        const briefs = [...pendingPlanGroups(summary)].flatMap((group) => {
          const plan = this.runtime.store.plan(group[0]!.plan_id)
          if (!plan) return []
          return partitionOutcomeRows(plan, group).map((partition) => {
            const stream = outcomeStream(plan, partition)
            return stream
              ? this.freshArchitectStreamContext(plan, stream.taskIDs)
              : `Resume plan ${plan.id}. Read its current state with lz-inspect-plan.`
          })
        })
        freshStreamContext = [...new Set(briefs)].join("\n\n")
      }
      await host.notify({
        sessionID,
        id: carrier.message_id,
        text:
          (freshStreamContext ? `${freshStreamContext}\n\n` : "") +
          coalescedOutcomeText(
            summary.map((row) => ({ planID: row.plan_id, payload: row.payload })),
            this.runtime.store.repository.projectCode(),
            guidance,
          ),
        resume: rows.some((row) => Boolean(row.resume)),
        metadata: ownership,
      })
    } catch (error) {
      // A lost response may still have admitted the notice. If it is queued or already
      // consumed it was delivered; otherwise it stays pending and the next tick retries.
      try {
        const seen = await this.outcomeObservation(carrier, sessionID, ownership)
        if (seen !== "queued" && seen !== "consumed") {
          this.hold(
            rows,
            "OUTCOME_DELIVERY_FAILED",
            { sessionID, error: errorText(error).slice(0, 300) },
            fence,
          )
          return true
        }
      } catch {
        this.hold(
          rows,
          "OUTCOME_DELIVERY_FAILED",
          { sessionID, error: errorText(error).slice(0, 300) },
          fence,
        )
        return true
      }
    }
    // The notice reached the session, so the runbooks it carried count as delivered.
    guidance.commit()
    for (const row of rows)
      this.outcomeState(
        row,
        "delivered",
        row.id === carrier.id
          ? {
              kind: "host-admitted",
              sessionID,
              coalescedOutboxIDs: [...carried],
              replacedMessageIDs: stale.map((entry) => entry.id),
            }
          : { kind: "merged-into-notice", byOutboxID: carrier.id },
        "OUTCOME_HOST_DELIVERED",
        fence,
      )
    for (const entry of stale) {
      if (!host.cancelOutcome) break
      try {
        await host.cancelOutcome({
          sessionID,
          inboxID: entry.id,
          ownership: entry.ownership,
        })
      } catch {
        // It was consumed or cancelled meanwhile; the next delivery lists the inbox again.
      }
    }
    await this.retireOldSessions(sessionID, rows, fence)
    return false
  }

  /** A recovery bundle stays addressed to the Architect it chose, not the current plan owner. */
  private async collectRecoveryBundles(
    partition: OutboxRow[],
    batch: DeliveryBatch,
    fence: number,
  ) {
    const current: OutboxRow[] = []
    for (const row of partition) {
      const payload = JSON.parse(row.payload)
      if (payload.status === "integration-review") {
        const review = new IntegrationReviewStore(this.runtime.store.repository).get(
          payload.reviewID,
        )
        if (
          !review ||
          review.planID !== row.plan_id ||
          review.round !== payload.round ||
          review.state !== payload.state
        ) {
          this.outcomeState(
            row,
            "superseded",
            { kind: "review-moved-on" },
            "OUTCOME_SUPERSEDED",
            fence,
          )
          continue
        }
        const auditor =
          review.sessionID &&
          (await this.runtime.host.session(review.sessionID, { messages: true }))
        if (auditor && reviewTurnUnsettled(review, auditor)) {
          batch.retry = true
          continue
        }
        const assignments = this.runtime.store.read((db) =>
          review.taskIDs.map((id) => taskPhase(db, id)),
        )
        if (assignments.some((a) => !a || a.operation_id !== review.id)) {
          if (
            this.runtime.store.read((db) =>
              db
                .query(
                  "SELECT 1 FROM runner_phase_upgrade_reviews WHERE review_id=?1 UNION ALL SELECT 1 FROM runner_task_phase_returns WHERE operation_id=?1 LIMIT 1",
                )
                .get(review.id),
            )
          ) {
            batch.retry = true
            continue
          }
          this.outcomeState(
            row,
            "superseded",
            { kind: "task-reassigned" },
            "OUTCOME_SUPERSEDED",
            fence,
          )
          continue
        }
        const decisionPhase = review.state === "stopped" ? "auditWaiting" : "decision"
        if (
          assignments.some(
            (a) => taskPhaseAction(a?.phase) !== "askArchitect" || a?.phase !== decisionPhase,
          )
        ) {
          batch.retry = true
          continue
        }
        const boundID = assignments[0]?.session_id ?? review.architectSessionID
        const bound = await this.runtime.host.session(boundID)
        const plan = this.runtime.store.plan(row.plan_id)!
        const recipient = this.runtime.validArchitect(bound) ? bound : await this.architect(plan)
        if (!recipient) {
          this.hold(
            [row],
            "OUTCOME_NO_ARCHITECT",
            {
              reviewID: review.id,
              sessionID: boundID,
              reason:
                "Bound review Architect unavailable. Delivery will retry the current plan owner.",
            },
            fence,
          )
          batch.retry = true
          continue
        }
        const stillAssigned = this.runtime.store.fencedAtomic(this.runtime.owner, fence, (db) => {
          if (
            !review.taskIDs.every((id) => {
              const a = taskPhase(db, id)
              return (
                a?.operation_id === review.id &&
                a.phase === decisionPhase &&
                a.session_id === boundID
              )
            })
          )
            return false
          if (recipient.id !== boundID)
            db.query(
              "UPDATE runner_task_phases SET session_id=? WHERE operation_id=? AND phase IN ('decision','auditWaiting')",
            ).run(recipient.id, review.id)
          return true
        })
        if (!stillAssigned) {
          batch.retry = true
          continue
        }
        // Existing 0.3.1 children finish by delivering a native background result to their parent.
        // A round that never admitted its prompt still needs the runtime's stopped notice.
        if (
          auditor &&
          auditor.parentID === recipient.id &&
          review.promptSent &&
          auditor.turn?.inputID === review.promptID &&
          (auditor.turn.state === "completed" || auditor.turn.state === "interrupted")
        ) {
          this.outcomeState(
            row,
            "delivered",
            { kind: "native-child-completion", sessionID: recipient.id },
            "OUTCOME_HOST_DELIVERED",
            fence,
          )
          continue
        }
        const pinned = this.retarget([row], recipient.id)
        if (
          this.runtime.architectRoute(recipient).reason === "cache-cold" &&
          this.runtime.host.requestCompaction &&
          this.runtime.store
            .architectStreamTaskIDs(recipient.id)
            .some((id) => review.taskIDs.includes(id))
        )
          for (const notice of pinned) batch.coldRows.add(notice.id)
        addSessionRows(batch, recipient.id, pinned)
        continue
      }
      if (!isRecoveryBundleRow(row)) {
        current.push(row)
        continue
      }
      const session = await this.runtime.host.session(row.session_id)
      if (this.runtime.validArchitect(session)) addSessionRows(batch, session.id, [row])
      else
        this.outcomeState(
          row,
          "superseded",
          { kind: "recovery-bundle-architect-unavailable" },
          "OUTCOME_SUPERSEDED",
          fence,
        )
    }
    return current
  }

  private async reuseStreamTarget(
    plan: PlanRow,
    initial: HostSession,
    stream: ReturnType<typeof outcomeStream>,
  ) {
    let target = initial
    let route = await this.runtime.architectRouteForPlan(plan, target, stream)
    if (route.sessionID && route.sessionID !== target.id) {
      const candidate = await this.runtime.host.session(route.sessionID)
      if (this.runtime.validArchitect(candidate)) {
        if (this.runtime.adoptArchitectOwner(plan, candidate.id)) target = candidate
        else target = (await this.architect(plan)) ?? target
      }
      route = await this.runtime.architectRouteForPlan(plan, target, stream)
    }
    return { target, route }
  }

  private async streamTarget(
    plan: PlanRow,
    initial: HostSession,
    current: OutboxRow[],
    batch: DeliveryBatch,
  ) {
    const stream = outcomeStream(plan, current)
    let { target, route } = await this.reuseStreamTarget(plan, initial, stream)
    let streamCreated = false
    if (
      route.action === "reuse" &&
      route.reason === "cache-cold" &&
      route.sessionID === initial.id &&
      initial.id === plan.owner
    ) {
      const previouslyDelivered = new Set(this.runtime.store.architectStreamTaskIDs(initial.id))
      for (const row of current) {
        const taskIDs = outcomeTaskIDs(row)
        // Plan-wide judgement is also a return when this session has received work for this plan.
        const returning = taskIDs.length
          ? taskIDs.some((id) => previouslyDelivered.has(id))
          : this.runtime.store.read((db) =>
              db
                .query(
                  "SELECT 1 FROM runner_outbox WHERE plan_id=? AND session_id=? AND state='delivered' AND resume=1 LIMIT 1",
                )
                .get(plan.id, initial.id),
            )
        if (row.resume && returning) batch.coldRows.add(row.id)
      }
    }
    if (route.action === "fresh" && stream) {
      const created = await this.runtime.createArchitectStream(plan, target, stream)
      if (created) {
        target = created
        streamCreated = true
        batch.freshStreamContexts.set(
          target.id,
          this.freshArchitectStreamContext(plan, stream.taskIDs),
        )
        route = await this.runtime.architectRouteForPlan(plan, target, stream)
      }
    }
    // A process can stop after native creation/adoption but before notify. Seed that first delivery again.
    if (
      route.action === "reuse" &&
      route.reason === "initial" &&
      stream &&
      (target.metadata?.lazersStreamTaskIDs ||
        this.runtime.store.continuation(plan.id)?.session_id === target.id)
    )
      batch.freshStreamContexts.set(
        target.id,
        this.freshArchitectStreamContext(plan, stream.taskIDs),
      )
    this.runtime.recordArchitectRoute(plan, route, target)
    return { target, route, streamCreated }
  }

  private collectAfterRenewal(
    plan: PlanRow,
    target: HostSession,
    current: OutboxRow[],
    batch: DeliveryBatch,
  ) {
    // Committed notices follow the successor; a deferred renewal waits without another idle turn.
    if (this.runtime.store.plan(plan.id)?.owner !== target.id) batch.renewed = true
    else if (
      !this.runtime.store
        .architectRenewalForSource(target.id)
        ?.error?.startsWith(RENEWAL_SUCCESSOR_REFUSED)
    )
      batch.retry = true
    else {
      // No successor could be created: the live predecessor keeps the plan and its news.
      addSessionRows(batch, target.id, this.retarget(current, target.id))
    }
  }

  private async collectPartition(
    plan: PlanRow,
    partition: OutboxRow[],
    batch: DeliveryBatch,
    fence: number,
  ) {
    const current = await this.collectRecoveryBundles(partition, batch, fence)
    if (!current.length) return
    const initial = await this.architect(plan)
    if (!initial) {
      batch.retry = true
      this.hold(
        current,
        "OUTCOME_NO_ARCHITECT",
        { owner: plan.owner, reason: "No live Architect could be found or created" },
        fence,
      )
      return
    }
    // Fresh-versus-reuse is decided only when there is news to deliver.
    const { target, route, streamCreated } = await this.streamTarget(plan, initial, current, batch)
    if (
      route.action === "fresh" &&
      !streamCreated &&
      (await this.runtime.considerArchitectRenewal(plan, target, fence))
    ) {
      this.collectAfterRenewal(plan, target, current, batch)
      return
    }
    addSessionRows(batch, target.id, this.retarget(current, target.id))
  }

  private async collectPlanGroups(batch: DeliveryBatch, fence: number, closeoutOnly: boolean) {
    const groups = pendingPlanGroups(this.runtime.store.pendingOutbox(this.runtime.directory))
    for (const group of groups) {
      const ordered = group.toSorted((a, b) => a.version - b.version || a.sequence - b.sequence)
      if (
        closeoutOnly &&
        !["accepted", "task-accepted", "cleanup-blocked"].includes(
          JSON.parse(ordered.at(-1)!.payload).status,
        )
      )
        continue
      if (this.runtime.store.architectRenewalBlocksDelivery(ordered[0]!.plan_id)) continue
      const planID = ordered[0]!.plan_id
      if (!this.runtime.store.plan(planID)) continue
      await this.runtime.reconcilePlan(planID, fence, "delivery", async () => {
        const plan = this.runtime.store.plan(planID)
        if (!plan) return
        try {
          const all = await this.currentRows(ordered, plan, fence)
          for (const partition of partitionOutcomeRows(plan, all))
            await this.collectPartition(plan, partition, batch, fence)
        } catch (error) {
          batch.retry = true
          throw error
        }
      })
    }
  }

  /** Returns true when notices remain pending for a retryable reason; the caller schedules a retry. */
  async deliver(fence: number, closeoutOnly = false): Promise<boolean> {
    // A user-set pause keeps every notice queued; nothing prompts an Architect.
    if (this.runtime.store.architectContactPaused()) return false
    const batch: DeliveryBatch = {
      retry: false,
      coldRows: new Set(),
      renewed: false,
      freshStreamContexts: new Map(),
      sessions: new Map(),
    }
    // Notices for different plans meet here when they share an Architect.
    await this.collectPlanGroups(batch, fence, closeoutOnly)
    for (const [sessionID, rows] of batch.sessions)
      if (
        await this.deliverSession(
          sessionID,
          rows,
          fence,
          batch.coldRows,
          batch.freshStreamContexts.get(sessionID),
        )
      )
        batch.retry = true
    // A renewal queued its handoff and moved the plan's notices: deliver them to the successor
    // now. A successor has no idle history, so this pass cannot renew it again.
    if (batch.renewed) return (await this.deliver(fence, closeoutOnly)) || batch.retry
    return batch.retry
  }
}
