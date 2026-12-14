import { planClosedByTaskDeliveries } from "./integration/merged-delivery.ts"
import { IntegrationReviewStore } from "./integration-review/store.ts"
import type { IntegrationReviewRecord } from "./integration-review/contract.ts"
import { reviewTurnUnsettled } from "./integration-review/execution.ts"
import {
  taskPhase,
  legacyConcernWorkerActive,
  phaseOwnsNextAction,
  queueWaitHasPhaseOwner,
  taskPhaseRecipient,
} from "./task-phase.ts"
import { prepareColdDispatch } from "./cold-dispatch.ts"
import { planWorkSettled } from "./plan-machine.ts"
import { planWorkNodes } from "./task-cancel.ts"
import type { ArchitectOwnership } from "./architect-ownership.ts"
import type { HostSession } from "./host.ts"
import { hostMessageByID } from "./host-reads.ts"
import type { PlanRow, OutboxRow } from "./store.ts"
import { addOutboxReceipt } from "./store.ts"
import { Delivery, guidanceLedgerFor } from "../guidance/index.ts"
import { isOwnedOutcomeTranscript, isOwnedQueuedOutcome, parseOutcomeOwnership } from "./inbox.ts"
import type { OutcomeOwnership } from "./inbox.ts"
import { sameProject } from "../project-key.ts"
import { outcomeTaskIDs } from "./outcome-streams.ts"
import { buildOutcomeNotice } from "./outcome-notice.ts"
import { boundReviewDecision, isReviewDecisionRow } from "./outcome-review-decision.ts"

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
  "pr-merged",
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

  /** An operator can rearm a queued notice after OpenCode stops its Architect turn. */
  async resumeQueuedOutcome(sessionID: string, messageID: string): Promise<boolean> {
    const { store, host } = this.runtime
    const current = () => {
      if (store.architectContactPaused()) return
      const row = store.outboxRowByMessage(sessionID, messageID)
      if (!row || row.state !== "delivered" || !row.resume) return
      const plan = store.plan(row.plan_id)
      const ownership = this.ownership(row)
      if (!plan || !ownership) return
      const payload = JSON.parse(row.payload)
      if (this.obsoleteReviewReminder(plan, payload, sessionID)) return
      if (payload.status === "integration-review") {
        if (!boundReviewDecision(store, row, sessionID)) return
      } else if (plan.owner !== sessionID) return
      return ownership
    }
    const ownership = current()
    return ownership && host.resumeOutcome
      ? host.resumeOutcome(ownership, () => current()?.lazersOutboxID === ownership.lazersOutboxID)
      : false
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
    let inbox: Awaited<ReturnType<NonNullable<typeof this.runtime.host.outcomeInbox>>> = []
    let inboxError: unknown
    let inboxFailed = false
    try {
      inbox = await this.runtime.host.outcomeInbox(sessionID)
    } catch (error) {
      inboxError = error
      inboxFailed = true
    }
    const entry = inbox.find((item) => item.id === message.message_id)
    if (entry) {
      if (ownership && isOwnedQueuedOutcome(entry, ownership)) return "queued"
      return "unowned"
    }
    // A response can be admitted before the inbox read observes it. If the inbox endpoint
    // is briefly unavailable, an exact transcript is still a durable consumed observation;
    // absence from both reads remains ambiguous and must retry.
    let transcript: Awaited<ReturnType<typeof hostMessageByID>>
    try {
      transcript = await hostMessageByID(this.runtime.host, sessionID, message.message_id)
    } catch (transcriptError) {
      if (inboxFailed) throw inboxError
      throw transcriptError
    }
    if (!transcript) {
      if (inboxFailed) throw inboxError
      return "missing"
    }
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
    if (payload.status === "pr-merged")
      return (
        ["integrated", "cancelling", "cancelled"].includes(plan.state) ||
        (typeof payload.taskID === "string" &&
          store.node(plan.id, payload.taskID)?.state === "cancelled")
      )
    if (payload.status === "recovery-bundle" && Array.isArray(payload.items))
      return payload.items.some((item) => {
        if (typeof item.planID !== "string") return false
        const current = store.plan(item.planID)
        return (
          !current ||
          current.owner !== recipient ||
          (item.kind === "accepted-unintegrated" && planClosedByTaskDeliveries(store, current)) ||
          (item.kind === "worker-concern"
            ? !legacyConcernWorkerActive(store, current, item.taskID, item.attemptID)
            : phaseOwnsNextAction(store, current, item.taskID ?? undefined))
        )
      })
    if (payload.status === HEALTH_CHECK_STATUS && typeof payload.taskID === "string")
      return (
        !legacyConcernWorkerActive(
          store,
          plan,
          payload.taskID,
          typeof payload.attemptID === "string" ? payload.attemptID : undefined,
        ) || plan.owner !== recipient
      )
    if (payload.status === "queue-review" && Array.isArray(payload.waiting))
      return payload.waiting.some((wait) => {
        const current = store.plan(wait.planID)
        return (
          current &&
          (queueWaitHasPhaseOwner(store, wait) ||
            (wait.state !== "running" &&
              (phaseOwnsNextAction(store, current) || planClosedByTaskDeliveries(store, current))))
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

  private noticeCurrentFor(
    row: OutboxRow,
    sessionID: string,
    decisions: Map<string, IntegrationReviewRecord>,
  ) {
    const plan = this.runtime.store.plan(row.plan_id)
    if (!plan) return false
    const payload = JSON.parse(row.payload)
    if (
      (row.state === "pending" || payload.status === "pr-merged") &&
      this.obsoleteReviewReminder(plan, payload, sessionID)
    )
      return false
    if (!isReviewDecisionRow(row)) return isRecoveryBundleRow(row) || plan.owner === sessionID
    const review = boundReviewDecision(this.runtime.store, row, sessionID)
    if (!review) return false
    decisions.set(row.id, review)
    return true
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
        if (boundReviewDecision(this.runtime.store, row, oldSession)) continue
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
  ): Promise<boolean> {
    const host = this.runtime.host
    let rows = pendingRows
    let carrier = rows.toSorted((a, b) => a.sequence - b.sequence).at(-1)!
    const failed = (error: unknown) => {
      this.hold(
        rows,
        "OUTCOME_DELIVERY_FAILED",
        {
          sessionID,
          messageID: carrier.message_id,
          error: errorText(error).slice(0, 300),
          reason:
            "Architect wake is pending. Check the bound OpenCode session and its inbox, then reconcile the plan after access is restored.",
        },
        fence,
      )
      return true
    }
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

    const carrierOwnership = this.ownership(carrier) ?? this.createOwnership(carrier, sessionID)
    const queuedCarrier = queued.find((entry) => isOwnedQueuedOutcome(entry, carrierOwnership))
    let observed = queuedCarrier?.metadata
    if (!observed) {
      try {
        const message = await hostMessageByID(host, sessionID, carrier.message_id)
        if (message && isOwnedOutcomeTranscript(message, carrierOwnership))
          observed = message.metadata
      } catch (error) {
        return failed(error)
      }
    }
    if (observed) {
      const covered = new Set(
        Array.isArray(observed.lazersOutboxIDs) ? observed.lazersOutboxIDs : [],
      )
      covered.add(carrier.id)
      for (const row of rows.filter((row) => covered.has(row.id)))
        this.outcomeState(
          row,
          "delivered",
          row.id === carrier.id
            ? {
                kind: queuedCarrier ? "native-inbox-observed" : "native-transcript-observed",
                sessionID,
                ...(covered.size > 1 ? { coalescedOutboxIDs: [...covered] } : {}),
              }
            : { kind: "merged-into-notice", byOutboxID: carrier.id },
          "OUTCOME_HOST_DELIVERED",
          fence,
        )
      return rows.some((row) => !covered.has(row.id))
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
      if (
        JSON.parse(row.payload).status === "pr-merged" ||
        isHealthCheckRow(row) ||
        isReviewDecisionRow(row)
      ) {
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

    // The pause may be set while this tick is already delivering: check again at the send.
    if (this.runtime.store.architectContactPaused()) return false
    const ownership = this.ownership(carrier) ?? this.createOwnership(carrier, sessionID)
    const ledger = guidanceLedgerFor(this.runtime.store.repository)
    if (this.runtime.host.messages)
      await ledger.refreshNativeBoundary(this.runtime.host.messages, sessionID)
    const guidance = new Delivery(sessionID, ledger)
    let carried: string[] = []
    const authorityChanged = new Error("Architect notice authority changed before submission")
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
                    (isReviewDecisionRow(row)
                      ? boundReviewDecision(this.runtime.store, row, session.id)
                      : this.runtime.store.plan(row.plan_id)?.owner === session.id)) &&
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
      // Native observation can yield during a cancellation, a new review round or a retarget.
      // Check the durable phase and recipient together after the last host read.
      const recipient = await host.session(sessionID)
      if (this.runtime.store.architectContactPaused()) return false
      if (!this.runtime.validArchitect(recipient)) return true
      const decisions = new Map<string, IntegrationReviewRecord>()
      const currentSummary = summary.filter((row) =>
        this.noticeCurrentFor(row, sessionID, decisions),
      )
      const included = new Set(currentSummary.map((row) => row.id))
      if (rows.some((row) => !included.has(row.id))) return true
      const pendingCurrent = () =>
        !this.runtime.store.architectContactPaused() &&
        rows.every((row) => {
          const current = this.runtime.store.outboxRowByID(row.id)
          return (
            current?.state === "pending" &&
            current.session_id === sessionID &&
            current.message_id === row.message_id &&
            (current.metadata === null || !!this.ownership(current))
          )
        })
      if (!pendingCurrent()) return true
      const notice = buildOutcomeNotice(
        this.runtime.store,
        currentSummary,
        sessionID,
        decisions,
        guidance,
        dispatch === "compacted",
      )
      carried = notice.outboxIDs
      await host.notify(
        {
          sessionID,
          id: carrier.message_id,
          text: notice.text,
          resume: rows.some((row) => Boolean(row.resume)),
          metadata: carried.length > 1 ? { ...ownership, lazersOutboxIDs: carried } : ownership,
        },
        () => {
          this.runtime.store.fenced(this.runtime.owner, fence, () => {
            if (
              !pendingCurrent() ||
              !currentSummary.every((row) => this.noticeCurrentFor(row, sessionID, decisions))
            )
              throw authorityChanged
          })
        },
      )
    } catch (error) {
      if (error === authorityChanged) return !this.runtime.store.architectContactPaused()
      // A lost response may still have admitted the notice. If it is queued or already
      // consumed it was delivered; otherwise it stays pending and the next tick retries.
      const seen = await this.outcomeObservation(carrier, sessionID, ownership).catch(
        () => undefined,
      )
      if (seen !== "queued" && seen !== "consumed") return failed(error)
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
              coalescedOutboxIDs: carried,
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
            (a) => taskPhaseRecipient(a?.phase) !== "architect" || a?.phase !== decisionPhase,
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
          this.runtime.store.hasPriorArchitectDelivery(row.plan_id, recipient.id, review.taskIDs)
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

  /**
   * Generic outcomes stay with the plan's current Architect. Task IDs describe the notice, not a
   * session boundary. Cache inspection is only meaningful when this is a return to the same owner.
   */
  private markColdReturns(
    plan: PlanRow,
    recipient: HostSession,
    rows: OutboxRow[],
    batch: DeliveryBatch,
  ) {
    const { host, store } = this.runtime
    if (
      recipient.id !== plan.owner ||
      !rows.some((row) => row.resume) ||
      !host.requestCompaction ||
      !host.message ||
      this.runtime.architectRoute(recipient).reason !== "cache-cold"
    )
      return
    for (const row of rows) {
      if (row.resume && store.hasPriorArchitectDelivery(plan.id, recipient.id, outcomeTaskIDs(row)))
        batch.coldRows.add(row.id)
    }
  }

  private async collectPlanNotices(
    plan: PlanRow,
    rows: OutboxRow[],
    batch: DeliveryBatch,
    fence: number,
  ) {
    const current = await this.collectRecoveryBundles(rows, batch, fence)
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
    this.markColdReturns(plan, initial, current, batch)
    addSessionRows(batch, initial.id, this.retarget(current, initial.id))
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
          await this.collectPlanNotices(plan, all, batch, fence)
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
      sessions: new Map(),
    }
    // Notices for different plans meet here when they share an Architect.
    await this.collectPlanGroups(batch, fence, closeoutOnly)
    for (const [sessionID, rows] of batch.sessions)
      if (await this.deliverSession(sessionID, rows, fence, batch.coldRows)) batch.retry = true
    return batch.retry
  }
}
