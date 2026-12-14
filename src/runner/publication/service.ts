import { PublicationBaseChanged } from "./host.ts"
import { randomUUID } from "node:crypto"
import { sameObservedPullRequest } from "../../code-review/integrations/pr-identity.ts"
import type { TaskRepository } from "../../storage.ts"
import {
  CodeReviewIntegrationTargetStore,
  assertDeliveryBranchAvailable,
  assertPullRequestAvailable,
} from "../../code-review/integrations/target-store.ts"
import type { CodeReviewIntegrationTarget } from "../../code-review/integrations/contract.ts"
import {
  PublicationStore,
  type PublicationInput,
  type PublicationResult,
  type PublicationRow,
} from "./store.ts"

export type PublicationHost = {
  publish(
    input: PublicationInput & {
      directory: string
      assertNotCancelled?: () => void
      expectedRemoteHead?: string | null
      boundPullRequest?: { id: string; number: number; url: string }
    },
    signal: AbortSignal,
  ): Promise<PublicationResult>
}

export type PublicationDeliveryContext = {
  hadBoundPullRequest: boolean
  initialLinkPending: boolean
}

export type PublicationServiceOptions = {
  repository: TaskRepository
  host: PublicationHost
  now?: () => number
  leaseMs?: number
  timeoutMs?: number
  batchSize?: number
  owner?: string
  wake?: (at: number) => void
  reconcileTaskPR?: (targetID: string) => Promise<void> | void
  onRefreshRequired?: (row: PublicationRow, error: PublicationBaseChanged) => Promise<void>
  onPublished?: (
    row: PublicationRow,
    result: PublicationResult,
    context: PublicationDeliveryContext,
  ) => Promise<void> | void
}

type PullRequestIdentity = { id: string; number: number; url: string }

function sameBoundPullRequest(
  before: PullRequestIdentity | undefined,
  after: PullRequestIdentity | undefined,
  repository: string,
): boolean {
  return before && after ? sameObservedPullRequest(before, after, repository) : before === after
}

function publicationTargetMatches(
  target: CodeReviewIntegrationTarget | undefined,
  row: PublicationRow,
  allowReconciliationBase: boolean,
): target is CodeReviewIntegrationTarget {
  return (
    !!target &&
    target.landingTaskID === row.taskID &&
    target.remote === row.remote &&
    target.repository === row.repository &&
    target.branch === row.headBranch &&
    (allowReconciliationBase || target.baseBranch === row.baseBranch)
  )
}

export class PublicationService {
  readonly store: PublicationStore
  private readonly now: () => number
  private readonly leaseMs: number
  private readonly timeoutMs: number
  private readonly batchSize: number
  private readonly owner: string
  private readonly targets: CodeReviewIntegrationTargetStore
  private readonly inFlight = new Map<AbortController, Promise<void>>()
  private tickPromise: Promise<number> | undefined
  private stopped = false

  constructor(private readonly options: PublicationServiceOptions) {
    this.store = new PublicationStore(options.repository)
    this.now = options.now ?? Date.now
    this.leaseMs = options.leaseMs ?? 120_000
    this.timeoutMs = options.timeoutMs ?? 90_000
    this.batchSize = options.batchSize ?? 4
    this.owner = options.owner ?? `publication-${randomUUID()}`
    this.targets = new CodeReviewIntegrationTargetStore(options.repository)
    this.options.wake?.(this.now())
  }

  enqueue(input: PublicationInput): PublicationRow {
    const row = this.store.enqueue(input, this.now())
    this.options.wake?.(row.nextAttemptAt)
    return row
  }

  async tick(): Promise<number> {
    if (this.stopped) return 0
    if (this.tickPromise) return this.tickPromise
    const running = this.runTick()
    this.tickPromise = running
    try {
      return await running
    } finally {
      if (this.tickPromise === running) this.tickPromise = undefined
    }
  }

  private async runTick(): Promise<number> {
    if (this.stopped) return 0
    const rows = this.store.claimDue(this.owner, this.now(), this.leaseMs, this.batchSize)
    try {
      await Promise.all(rows.map((row) => this.publish(row)))
    } finally {
      if (!this.stopped) {
        const next = this.store.nextWakeAt()
        if (next !== undefined) this.options.wake?.(next)
      }
    }
    return rows.length
  }

  async drain(): Promise<void> {
    const tick = this.tickPromise
    if (tick) await tick
    await Promise.all(this.inFlight.values())
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const controller of this.inFlight.keys()) controller.abort()
    await this.drain()
  }

  private async publish(row: PublicationRow): Promise<void> {
    const controller = new AbortController()
    if (this.stopped) {
      this.store.markRetry(row.leaseOwner!, row.id, "Publication service stopped", this.now())
      return
    }
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs)
    const operation = this.publishWithLease(row, controller).finally(() => clearTimeout(timeout))
    this.inFlight.set(controller, operation)
    try {
      await operation
    } finally {
      this.inFlight.delete(controller)
    }
  }

  private async publishWithLease(row: PublicationRow, controller: AbortController): Promise<void> {
    const assertNotCancelled = () => {
      if (this.store.retireCancelled(row.leaseOwner!, row.id))
        throw new Error("Publication cancelled before submitting to GitHub")
    }
    try {
      assertNotCancelled()
      const initialBoundPullRequest = this.boundPullRequest(row, true)
      if (initialBoundPullRequest) await this.options.reconcileTaskPR?.(row.targetID)
      const current = this.store.renewForPublish(
        row.leaseOwner!,
        row.id,
        row.reviewedCommit,
        this.now(),
        this.leaseMs,
      )
      if (!current) throw new Error("Publication lease was lost before publishing")
      const boundPullRequest = this.boundPullRequest(current)
      if (!sameBoundPullRequest(initialBoundPullRequest, boundPullRequest, current.repository))
        throw new Error("The bound pull request changed during publication reconciliation")
      assertNotCancelled()
      const result = await this.options.host.publish(
        {
          ...current,
          directory: current.projectDirectory,
          assertNotCancelled,
          expectedRemoteHead: current.publishedCommit,
          boundPullRequest,
        },
        controller.signal,
      )
      this.bindPublishedPullRequest(current, result)
      assertNotCancelled()
      await this.options.onPublished?.(current, result, {
        hadBoundPullRequest: Boolean(boundPullRequest),
        initialLinkPending: current.publishedCommit === null,
      })
      await this.options.reconcileTaskPR?.(current.targetID)
      if (!this.store.markPublished(current.leaseOwner!, current.id, result, this.now()))
        throw new Error("Publication lease was lost before recording success")
    } catch (error) {
      if (this.store.retireCancelled(row.leaseOwner!, row.id)) return
      const retry = this.store.markRetry(
        row.leaseOwner!,
        row.id,
        error,
        this.now(),
        error instanceof PublicationBaseChanged ? 3_600_000 : undefined,
      )
      // The outcome journal deduplicates. Revisit the notice after a restart between
      // recording the publication retry and enqueueing the architect outcome.
      if (retry && error instanceof PublicationBaseChanged)
        await this.options.onRefreshRequired?.(row, error)
    }
  }

  private bindPublishedPullRequest(row: PublicationRow, result: PublicationResult): void {
    this.options.repository.atomic((db) => {
      const current = db
        .query(
          "SELECT 1 FROM runner_publications WHERE id=? AND state='publishing' AND lease_owner=? AND reviewed_commit=?",
        )
        .get(row.id, row.leaseOwner, row.reviewedCommit)
      if (!current) throw new Error("Publication was superseded before binding the PR")
      this.targets.bindPullRequestIn(
        db,
        row.targetID,
        {
          id: result.pullRequestID,
          number: result.pullRequestNumber,
          url: result.pullRequestURL,
          title: result.pullRequestTitle,
        },
        this.now(),
      )
    })
  }

  private boundPullRequest(
    row: PublicationRow,
    allowReconciliationBase = false,
  ): { id: string; number: number; url: string } | undefined {
    return this.options.repository.read((db) => {
      const target = this.targets.targetIn(db, row.targetID)?.target
      if (!publicationTargetMatches(target, row, allowReconciliationBase))
        throw new Error(
          "Reconcile the landing task and its recorded GitHub target before publication",
        )
      assertDeliveryBranchAvailable(
        db,
        row.projectDirectory,
        row.targetID,
        row.repository,
        row.headBranch,
      )
      const pullRequest = target.pullRequest
      if (!pullRequest || pullRequest.number === null) return undefined
      assertPullRequestAvailable(
        db,
        row.projectDirectory,
        row.targetID,
        pullRequest,
        row.repository,
      )
      return { id: pullRequest.id, number: pullRequest.number, url: pullRequest.url }
    })
  }
}
