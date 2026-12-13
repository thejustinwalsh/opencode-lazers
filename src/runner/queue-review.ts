import { planClosedByTaskDeliveries } from "./integration/merged-delivery.ts"
import { queueWaitHasPhaseOwner, phaseOwnsNextAction } from "./task-phase.ts"
import type { OutboxRow } from "./store.ts"
import { PROJECT_RECONCILIATION_INTERVAL_MS } from "./scheduler-coordinator.ts"
import { verificationActivitiesForDatabase } from "./verification-activities.ts"
import type { ArchitectOwnership } from "./architect-ownership.ts"
import type { OutcomeDelivery } from "./outcome-delivery.ts"
import type { RuntimeJournal } from "./runtime-journal.ts"
import type { TaskRuntime } from "./runtime.ts"
import type { WorkerObservation } from "./worker-observation.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import { planIs } from "./identity-read.ts"

type QueueWait = {
  planID: string
  prerequisitePlanIDs?: string[]
  reservationTaskIDs?: string[]
  state?: string
}

/** What `QueueReview` reads from the coordinator and its sibling modules; calls are lazy arrows. */
export type QueueReviewDeps = {
  backgroundBlockReason: WorkerObservation["backgroundBlockReason"]
  outcome: RuntimeJournal["outcome"]
  fallowGate: TaskRuntime["fallowGate"]
  outcomeDelivery: OutcomeDelivery
  validArchitect: ArchitectOwnership["validArchitect"]
}

/**
 * Queue review: asking the Architect to review the queue of finished work, and releasing the holds a
 * fixed Fallow configuration lifts. Moved out of `TaskRuntime` without rewriting; the private aliases
 * below keep the member bodies identical to what they were.
 */
export class QueueReview {
  private readonly backgroundBlockReason: QueueReviewDeps["backgroundBlockReason"]
  private readonly outcome: QueueReviewDeps["outcome"]
  private readonly fallowGate: QueueReviewDeps["fallowGate"]
  private readonly outcomeDelivery: QueueReviewDeps["outcomeDelivery"]
  private readonly validArchitect: QueueReviewDeps["validArchitect"]

  constructor(
    private readonly core: RuntimeCore,
    deps: QueueReviewDeps,
  ) {
    this.backgroundBlockReason = (...args) => deps.backgroundBlockReason(...args)
    this.outcome = (...args) => deps.outcome(...args)
    this.fallowGate = (...args) => deps.fallowGate(...args)
    this.outcomeDelivery = deps.outcomeDelivery
    this.validArchitect = deps.validArchitect
  }

  private get host() {
    return this.core.host
  }

  private get now() {
    return this.core.now
  }

  private get owner() {
    return this.core.owner
  }

  private get store() {
    return this.core.store
  }

  private get directory() {
    return this.core.directory
  }

  private nativeDeliveryRow(message: OutboxRow) {
    const receipt = this.store.outboxReceipts(message.id).at(-1)
    const fields = typeof receipt === "object" && receipt !== null ? receipt : undefined
    if (
      fields &&
      "kind" in fields &&
      fields.kind === "merged-into-notice" &&
      "byOutboxID" in fields &&
      typeof fields.byOutboxID === "string"
    ) {
      const carrier = this.store.outboxRowByID(fields.byOutboxID)
      if (carrier?.session_id === message.session_id) return carrier
    }
    return message
  }

  /**
   * Each Architect is asked about the waits of the plans it owns now. One that is busy, waiting for
   * a human or unreadable keeps only its own waits.
   */
  async requestQueueReview(waits: QueueWait[], fence: number) {
    const current = () => {
      const waiting = new Map<string, { wait: QueueWait; owner: string }>()
      for (const wait of waits) {
        const plan = this.store.plan(wait.planID)
        if (
          plan?.state === "running" &&
          !this.store.effectiveDispatchPause(wait.planID) &&
          !queueWaitHasPhaseOwner(this.store, wait)
        )
          waiting.set(wait.planID, { wait, owner: plan.owner })
      }
      // A delivered notice is not resolution. Revisit unfinished review on the normal cadence.
      for (const plan of this.store.runnablePlans(new Set(), [
        "blocked",
        "accepted",
        "cleanup-blocked",
      ])) {
        if (
          !this.store.effectiveDispatchPause(plan.id) &&
          !phaseOwnsNextAction(this.store, plan) &&
          !planClosedByTaskDeliveries(this.store, plan)
        )
          waiting.set(plan.id, {
            wait: { planID: plan.id, state: plan.state },
            owner: plan.owner,
          })
      }
      const owners = new Map<string, QueueWait[]>()
      for (const { wait, owner } of waiting.values())
        if (owner) owners.set(owner, [...(owners.get(owner) ?? []), wait])
      return owners
    }
    const failures: unknown[] = []
    for (const [owner, waiting] of current())
      try {
        await this.requestOwnerReview(owner, waiting, () => current().get(owner), waits, fence)
      } catch (error) {
        failures.push(error)
      }
    if (failures.length) throw failures[0]
  }
  /** The plans and tasks an owner's waits depend on, through other waiting plans, and its own plans. */
  private reviewDependencies(owner: string, waiting: QueueWait[], waits: QueueWait[]) {
    const byPlan = new Map(waits.map((wait) => [wait.planID, wait]))
    const plans = new Set(waiting.map((wait) => wait.planID))
    const tasks = new Set<string>()
    for (const planID of plans) {
      const wait = byPlan.get(planID)
      for (const id of wait?.prerequisitePlanIDs ?? []) plans.add(id)
      for (const id of wait?.reservationTaskIDs ?? []) tasks.add(id)
    }
    return {
      plan: (planID: string) => plans.has(planID) || this.store.plan(planID)?.owner === owner,
      task: (taskID: string) => tasks.has(taskID),
    }
  }
  private async requestOwnerReview(
    owner: string,
    waiting: QueueWait[],
    current: () => QueueWait[] | undefined,
    waits: QueueWait[],
    fence: number,
  ) {
    const anchor = waiting[0]!
    const review = { waiting }
    const event = "QUEUE_REVIEW_REQUESTED"
    const prior = this.store.read((db) =>
      db
        .query<OutboxRow & { requestedAt: number }, [string, string]>(
          `SELECT o.*, o.rowid AS sequence, CAST(json_extract(o.payload,'$.version') AS INTEGER) AS version,
                COALESCE(json_extract(o.payload,'$.requestedAt'),
                  (SELECT max(t.created_at) FROM runner_transitions t
                   WHERE ${planIs(db, "runner_transitions", "t", "o.plan_id")} AND t.event='QUEUE_REVIEW_REQUESTED'), 0) AS requestedAt
           FROM runner_outbox o
          WHERE o.plan_id=? AND json_extract(o.payload,'$.status')='queue-review'
            AND json_extract(o.payload,'$.waiting')=?
          ORDER BY o.rowid DESC LIMIT 1`,
        )
        .get(anchor.planID, JSON.stringify(waiting)),
    )
    if (prior?.state === "pending") return
    const version = this.store.plan(anchor.planID)?.version
    if (prior && this.now() - prior.requestedAt < PROJECT_RECONCILIATION_INTERVAL_MS) return
    const needsReview = waiting.some((wait) => wait.state !== undefined)
    const reviewPlans = new Set(waiting.map((wait) => wait.planID))
    const dependencies = this.reviewDependencies(owner, waiting, waits)
    // Another owner's work holds this review only where one of its waits depends on it.
    const related = () =>
      this.store
        .activeProjectAttempts()
        .filter(
          (attempt) => dependencies.plan(attempt.plan_id) || dependencies.task(attempt.task_id),
        )
    const checking = () =>
      verificationActivitiesForDatabase(this.store.repository.path).some(
        (activity) =>
          activity.metadata.projectDirectory === this.directory &&
          activity.state === "running" &&
          (typeof activity.metadata.planID === "string"
            ? needsReview
              ? reviewPlans.has(activity.metadata.planID)
              : dependencies.plan(activity.metadata.planID) ||
                related().some((attempt) => attempt.plan_id === activity.metadata.planID)
            : !needsReview),
      )
    if (checking()) return
    const active = related()
    for (const attempt of needsReview ? [] : active) {
      const session = await this.host.session(attempt.session_id)
      if (
        session?.busy ||
        session?.pendingInput ||
        session?.observationUnstable ||
        (session && this.backgroundBlockReason(session))
      )
        return
    }
    const architect = await this.host.session(owner)
    if (
      architect?.busy ||
      architect?.pendingInput ||
      architect?.observationUnstable ||
      (architect?.pendingPermissions ?? 0) > 0 ||
      (architect?.pendingForms ?? 0) > 0
    )
      return

    if (prior?.state === "delivered") {
      // A review queued for this recipient is not asked again. A delivered review for a
      // predecessor is not evidence that the replacement Architect has received it.
      const recipientReview =
        prior.session_id === owner
          ? prior
          : this.store.read((db) =>
              db
                .query<OutboxRow, [string, string, string]>(
                  `SELECT o.*, o.rowid AS sequence,
                          CAST(json_extract(o.payload,'$.version') AS INTEGER) AS version
                     FROM runner_outbox o
                    WHERE o.plan_id=? AND o.session_id=?
                      AND json_extract(o.payload,'$.status')='queue-review'
                      AND json_extract(o.payload,'$.waiting')=?
                    ORDER BY o.rowid DESC LIMIT 1`,
                )
                .get(anchor.planID, owner, JSON.stringify(waiting)),
            )
      if (recipientReview?.state === "pending") return
      if (recipientReview?.state === "delivered" && recipientReview.version === version) {
        if (!this.validArchitect(architect)) return
        const delivery = this.nativeDeliveryRow(recipientReview)
        const observation = await this.outcomeDelivery.outcomeObservation(
          delivery,
          owner,
          this.outcomeDelivery.ownership(delivery),
        )
        if (observation === "queued" || observation === "consumed") return
      }
    }
    this.store.fenced(this.owner, fence, () => {
      if (
        checking() ||
        JSON.stringify(current()) !== JSON.stringify(waiting) ||
        related().some(
          (attempt) =>
            !active.some(
              (observed) =>
                observed.id === attempt.id &&
                observed.message_id === attempt.message_id &&
                observed.state === attempt.state,
            ),
        )
      )
        return
      const requestedAt = this.now()
      this.store.record(anchor.planID, null, event, { ...review, requestedAt })
      this.outcome(anchor.planID, { status: "queue-review", ...review, requestedAt }, true)
    })
  }
  /**
   * Plans held at dispatch because the project had no Fallow config resume on their own once one
   * exists (the same running transition the Architect's `run` makes), so a queued task never
   * dead-ends on a rule that arrived after it.
   */
  async releaseFallowConfigHolds(fence: number) {
    const held = this.store.read((db) =>
      db
        .query<{ id: string }, [string]>(
          "SELECT id FROM runner_plans WHERE project_directory=? AND state='blocked' AND reason LIKE 'FALLOW_CONFIG_REQUIRED%'",
        )
        .all(this.directory),
    )
    if (held.length === 0 || (await this.fallowGate())) return
    for (const { id } of held)
      this.store.fenced(this.owner, fence, (db) => {
        const changed = db
          .query(
            "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'running'),reason=NULL,version=version+1 WHERE id=? AND state='blocked' AND reason LIKE 'FALLOW_CONFIG_REQUIRED%'",
          )
          .run(id).changes
        if (changed === 1)
          this.store.record(id, null, "RECONCILE_REQUESTED", {
            caller: "fallow-config",
            verificationEpoch: this.store.plan(id)!.version,
          })
      })
  }
}
