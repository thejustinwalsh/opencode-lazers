import { randomUUID } from "node:crypto"
import type { TaskRepository } from "../../storage.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import {
  PrDeliveryStore,
  type PrDeliveryInput,
  type PrDeliveryObservation,
  type PrDeliveryRow,
} from "./store.ts"
import type { PrDeliveryHost } from "./host.ts"
import {
  claimDuePrDeliveries,
  claimPrDelivery,
  nextPrDeliveryWake,
  releasePrDelivery,
  retryPrDelivery,
} from "./lease.ts"
import { replanTaskPR, type ReplanTaskPRInput } from "./replan.ts"

export type { PrDeliveryHost } from "./host.ts"

export type PrDeliveryServiceOptions = {
  repository: TaskRepository
  host: PrDeliveryHost
  directory: string
  now?: () => number
  leaseMs?: number
  timeoutMs?: number
  batchSize?: number
  wake?: (delayMs: number) => void
  owner?: string
  onObserved?: (before: PrDeliveryRow, after: PrDeliveryRow) => void
}

export class PrDeliveryService {
  readonly store: PrDeliveryStore
  private readonly targets: CodeReviewIntegrationTargetStore
  private readonly now: () => number
  private readonly leaseMs: number
  private readonly timeoutMs: number
  private readonly batchSize: number
  private readonly owner: string
  private running: Promise<number> | undefined
  private stopped = false
  private readonly inFlight = new Map<AbortController, Promise<void>>()
  private readonly inFlightTargets = new Map<string, Promise<PrDeliveryRow>>()

  constructor(private readonly options: PrDeliveryServiceOptions) {
    this.store = new PrDeliveryStore(options.repository)
    this.targets = new CodeReviewIntegrationTargetStore(options.repository)
    this.now = options.now ?? Date.now
    this.owner = options.owner ?? `pr-delivery-${randomUUID()}`
    this.leaseMs = options.leaseMs ?? 120_000
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.batchSize = options.batchSize ?? 4
    this.options.wake?.(0)
  }

  async reconcileTaskPR(targetID: string): Promise<PrDeliveryRow> {
    if (this.stopped) throw new Error("PR delivery reconciliation is stopped")
    const active = this.inFlightTargets.get(targetID)
    if (active) return active
    const operation = this.reconcileTaskPROnce(targetID)
    this.inFlightTargets.set(targetID, operation)
    try {
      return await operation
    } finally {
      this.inFlightTargets.delete(targetID)
    }
  }

  private async reconcileTaskPROnce(targetID: string): Promise<PrDeliveryRow> {
    const input = this.inputForTarget(targetID)
    if (!input) throw new Error("The integration target has no bound GitHub pull request")
    this.store.bind(input)
    const ticket = this.owner + "/" + randomUUID()
    if (!claimPrDelivery(this.options.repository, targetID, this.now(), this.leaseMs, ticket))
      throw new Error("The PR reconciliation was claimed by another runtime")
    return this.observe(targetID, ticket)
  }

  async replanTaskPR(input: ReplanTaskPRInput): Promise<PrDeliveryRow> {
    if (this.stopped) throw new Error("PR delivery reconciliation is stopped")
    const target = this.targets.target(input.targetID)?.target
    if (!target?.repository || !target.remote || !target.pullRequest?.number)
      throw new Error("The integration target has no bound GitHub pull request")
    const bound = this.inputForTarget(input.targetID)
    if (!bound) throw new Error("The integration target has no complete PR delivery binding")
    if (bound.reviewedHead !== input.expectedHead)
      throw new Error("The reviewed PR head changed; re-inspect before replanning")
    this.store.bind(bound)
    const current = await this.reconcileTaskPR(input.targetID)
    if (
      current.observation?.state !== "OPEN" ||
      current.currentHead !== input.expectedHead ||
      current.currentBaseBranch !== input.baseBranch ||
      current.currentBaseRevision !== input.baseRevision
    )
      throw new Error(
        "GitHub changed the reviewed PR comparison. Inspect its current head and base before replanning.",
      )
    replanTaskPR(this.options.repository, input, this.now())
    return this.reconcileTaskPR(input.targetID)
  }

  async tick(): Promise<number> {
    if (this.stopped) return 0
    if (this.running) return this.running
    this.running = this.run()
    try {
      return await this.running
    } finally {
      this.running = undefined
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const controller of this.inFlight.keys()) controller.abort()
    await Promise.all(this.inFlight.values())
  }

  private async run(): Promise<number> {
    this.refreshTargets()
    const ticket = this.owner + "/" + randomUUID()
    const targetIDs = claimDuePrDeliveries(
      this.options.repository,
      this.now(),
      this.leaseMs,
      this.batchSize,
      ticket,
    )
    await Promise.all(
      targetIDs.map((targetID) => this.observe(targetID, ticket).catch(() => undefined)),
    )
    this.scheduleNext()
    return targetIDs.length
  }

  private scheduleNext() {
    if (this.stopped) return
    const next = nextPrDeliveryWake(this.options.repository)
    if (next !== undefined) this.options.wake?.(Math.max(0, next - this.now()))
  }

  private refreshTargets(): void {
    const targets = this.options.repository.read((db) =>
      db
        .query<{ targetID: string }, [string]>(
          `SELECT t.target_id AS targetID FROM code_review_integration_targets t
       LEFT JOIN runner_pr_deliveries d
         ON d.project_directory=t.project_directory AND d.target_id=t.target_id
       WHERE t.project_directory=? AND t.pull_request_json IS NOT NULL
         AND t.repository IS NOT NULL AND t.remote_name IS NOT NULL
         AND (d.id IS NULL OR d.reviewed_head<>t.observed_head OR d.expected_base_revision<>t.base_revision)
       ORDER BY t.updated_at,t.target_id LIMIT 100`,
        )
        .all(this.options.repository.projectDirectory),
    )
    for (const row of targets) {
      const input = this.inputForTarget(row.targetID)
      if (input) this.store.bind(input)
    }
  }

  private inputForTarget(targetID: string): PrDeliveryInput | undefined {
    const stored = this.targets.target(targetID)
    const target = stored?.target
    const pullRequest = target?.pullRequest
    const taskID = target?.landingTaskID ?? target?.taskIDs[0]
    if (
      !target ||
      !target.repository ||
      !target.remote ||
      !pullRequest?.number ||
      !pullRequest.id ||
      !pullRequest.url ||
      !taskID
    )
      return undefined
    const reviewedHead = stored!.observedHead
    return {
      now: this.now(),
      projectDirectory: this.options.repository.projectDirectory,
      taskID,
      targetID,
      remote: target.remote,
      repository: target.repository,
      pullRequestID: pullRequest.id,
      pullRequestNumber: pullRequest.number,
      pullRequestURL: pullRequest.url,
      branch: target.branch,
      baseBranch: target.baseBranch,
      baseRevision: target.baseRevision,
      reviewedHead,
    }
  }

  private async observe(targetID: string, ticket: string): Promise<PrDeliveryRow> {
    const row = this.store.read(this.options.repository.projectDirectory, targetID)
    if (!row) throw new Error("The PR delivery target is not bound")
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    const previousParent = row.currentBelowPullRequest ?? row.lastBelowPullRequest
    const operation = this.options.host.observePullRequest(
      {
        directory: this.options.directory,
        remote: row.remote,
        repository: row.repository,
        pullRequestNumber: row.pullRequestNumber,
        ...(previousParent && {
          previousParent: { number: previousParent, branch: row.expectedBaseBranch },
        }),
        ...((row.currentStackNumber ?? row.lastStackNumber)
          ? { expectedStackNumber: row.currentStackNumber ?? row.lastStackNumber! }
          : {}),
      },
      controller.signal,
    )
    const tracked = operation
      .then((observation) => {
        const next: PrDeliveryObservation = {
          ...observation,
          now: this.now(),
          nextWakeAt:
            observation.state === "MERGED"
              ? null
              : this.now() + (observation.state === "CLOSED" ? 5 * 60_000 : 60_000),
        }
        return this.options.repository.atomic(() => {
          const observed = this.store.observe(
            this.options.repository.projectDirectory,
            targetID,
            next,
            row.version,
          )
          this.options.onObserved?.(row, observed)
          if (
            row.state !== observed.state ||
            row.reason !== observed.reason ||
            row.currentHead !== observed.currentHead ||
            row.currentBaseRevision !== observed.currentBaseRevision ||
            row.currentBaseBranch !== observed.currentBaseBranch ||
            row.currentStackNumber !== observed.currentStackNumber ||
            row.currentMergeCommit !== observed.currentMergeCommit ||
            row.currentStackMembers?.join(",") !== observed.currentStackMembers?.join(",")
          )
            this.options.repository.changed()
          return observed
        })
      })
      .catch((error) => {
        retryPrDelivery(this.options.repository, targetID, this.now(), error, row.version, ticket)
        throw error
      })
      .finally(() => {
        clearTimeout(timer)
        releasePrDelivery(this.options.repository, targetID, ticket)
        this.scheduleNext()
      })
    this.inFlight.set(
      controller,
      tracked.then(
        () => undefined,
        () => undefined,
      ),
    )
    try {
      return await tracked
    } finally {
      this.inFlight.delete(controller)
    }
  }
}
