import type { ReviewActionDeliveryResult } from "./review-action-delivery.ts"
import {
  claimTestRetryIn,
  settleTestRetryIn,
  deliverDueReviewActions,
  markReviewEnrollmentIn,
  markReviewEnrollmentFailureIn,
  observeReviewWatchIn,
  readReviewWatchIn,
  type PrReviewAction,
  type PrReviewActionLease,
  type ReviewPolicy,
} from "./review-watch.ts"
import { sameObservedPullRequest } from "../../code-review/integrations/pr-identity.ts"
import { mayPromoteDraftIn } from "./draft-authority.ts"
import {
  deliveryPullRequest,
  matchesPullRequestObservation,
  sameObservedDeliveryPullRequest,
} from "./identity.ts"
import type { CommentJudge } from "./comment-triage.ts"
import { globalSettingsIn, repositoryReviewIn } from "../../projects/settings.ts"
import { randomUUID } from "node:crypto"
import type { TaskRepository } from "../../storage.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import {
  PrDeliveryStore,
  publicationRewriteParent,
  readMergeAuthorityIn,
  readPrDeliveryIn,
  restackedParent,
  type PrDeliveryInput,
  type PrDeliveryObservation,
  type PrDeliveryRow,
  type PublicationAnchorAdvance,
} from "./store.ts"
import type { PrDeliveryHost } from "./host.ts"
import type { RewriteSource } from "./restack.ts"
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
  commentJudge?: CommentJudge
  deliverReviewAction?: (
    action: PrReviewAction,
    signal: AbortSignal,
    lease: PrReviewActionLease,
  ) => Promise<ReviewActionDeliveryResult>
  onReviewAction?: (
    action: PrReviewAction,
    lease: PrReviewActionLease,
  ) => Promise<"submitted" | "manual" | "retry" | void>
  cleanWorkspace?: (now: number) => Promise<void>
  verifyRewrite?: (
    row: RewriteSource,
    observation: PrDeliveryObservation,
    parent: string,
    signal: AbortSignal,
  ) => Promise<void>
  owner?: string
  onObserved?: (before: PrDeliveryRow, after: PrDeliveryRow) => void
}

type RewriteVerification = {
  observation: PrDeliveryObservation
  verifiedRewrite: boolean
  publicationAnchorAdvance?: PublicationAnchorAdvance
}

type PrDeliveryReconciliationOrigin = "operator" | "publication"

function unchangedRewriteFailure(
  retryFailedRewrite: boolean,
  publicationParent: unknown,
  reviewedParent: unknown,
  previous: PrDeliveryObservation | undefined,
  observation: PrDeliveryObservation,
): PrDeliveryObservation | undefined {
  if (
    retryFailedRewrite ||
    (!publicationParent && !reviewedParent) ||
    !previous?.rewriteFailure?.reason ||
    previous.head !== observation.head ||
    previous.base !== observation.base ||
    previous.baseRevision !== observation.baseRevision
  )
    return
  return { ...observation, rewriteFailure: previous.rewriteFailure }
}

function waitForSignal<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const aborted = () => {
      cleanup()
      reject(signal.reason)
    }
    const cleanup = () => signal.removeEventListener("abort", aborted)
    signal.addEventListener("abort", aborted, { once: true })
    operation.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error: unknown) => {
        cleanup()
        reject(error)
      },
    )
  })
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
  private readonly lifetime = new AbortController()
  private readonly inFlight = new Map<AbortController, Promise<void>>()
  private readonly inFlightTargets = new Map<
    string,
    { operation: Promise<PrDeliveryRow>; retryFailedRewrite: boolean }
  >()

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

  setCommentJudge(judge: CommentJudge) {
    this.options.commentJudge = judge
  }

  get signal(): AbortSignal {
    return this.lifetime.signal
  }

  async reconcileTaskPR(
    targetID: string,
    signal?: AbortSignal,
    origin: PrDeliveryReconciliationOrigin = "operator",
  ): Promise<PrDeliveryRow> {
    if (this.stopped) throw new Error("PR delivery reconciliation is stopped")
    signal?.throwIfAborted()
    const active = this.inFlightTargets.get(targetID)
    if (active) {
      if (origin === "operator" && !active.retryFailedRewrite) {
        const retry = active.operation.then(
          () => this.reconcileTaskPR(targetID, signal, origin),
          () => this.reconcileTaskPR(targetID, signal, origin),
        )
        return waitForSignal(retry, signal)
      }
      return waitForSignal(active.operation, signal)
    }
    const operation = this.reconcileTaskPROnce(
      targetID,
      signal,
      this.publicationAnchor(targetID),
      origin === "operator",
    )
    const current = { operation, retryFailedRewrite: origin === "operator" }
    this.inFlightTargets.set(targetID, current)
    const clear = () => {
      if (this.inFlightTargets.get(targetID) === current) this.inFlightTargets.delete(targetID)
    }
    operation.then(clear, clear)
    return waitForSignal(operation, signal)
  }

  private async reconcileTaskPROnce(
    targetID: string,
    signal?: AbortSignal,
    publicationAnchor?: PublicationAnchorAdvance,
    retryFailedRewrite = true,
  ): Promise<PrDeliveryRow> {
    const input = this.inputForTarget(targetID)
    if (!input) throw new Error("The integration target has no bound GitHub pull request")
    this.store.bind(input)
    const ticket = this.owner + "/" + randomUUID()
    if (!claimPrDelivery(this.options.repository, targetID, this.now(), this.leaseMs, ticket))
      throw new Error("The PR reconciliation was claimed by another runtime")
    return this.observe(targetID, ticket, true, signal, publicationAnchor, retryFailedRewrite)
  }

  private publicationAnchor(targetID: string): PublicationAnchorAdvance | undefined {
    return this.options.repository.read((db) => {
      if (
        !db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_publications'")
          .get()
      )
        return undefined
      const row = db
        .query<PublicationAnchorAdvance, [string, string]>(
          `SELECT id AS publicationID,
                  published_commit AS expectedPublishedCommit,
                  reviewed_commit AS reviewedCommit
           FROM runner_publications
           WHERE project_directory=? AND target_id=? AND state IN ('queued','publishing')
             AND published_commit IS NOT NULL LIMIT 1`,
        )
        .get(this.options.repository.projectDirectory, targetID)
      return row ?? undefined
    })
  }

  private async verifyRewriteCandidate(
    row: PrDeliveryRow,
    targetID: string,
    ticket: string,
    controller: AbortController,
    candidate: PrDeliveryObservation,
    parent: string,
    signal: AbortSignal,
    read: () => Promise<PrDeliveryObservation>,
    stillCurrent: (current: PrDeliveryObservation) => boolean,
    source: RewriteSource = row,
  ): Promise<{ current: PrDeliveryObservation; failure?: string }> {
    const renewal = setInterval(
      () => {
        const now = this.now()
        const held = this.options.repository.atomic(
          (db) =>
            db
              .query(
                "UPDATE runner_pr_deliveries SET lease_expires_at=? WHERE project_directory=? AND target_id=? AND version=? AND lease_owner=? AND lease_expires_at>?",
              )
              .run(now + this.leaseMs, row.projectDirectory, targetID, row.version, ticket, now)
              .changes,
        )
        if (!held) controller.abort()
      },
      Math.max(1, Math.floor(this.leaseMs / 3)),
    )
    try {
      let failure: string | undefined
      try {
        await this.options.verifyRewrite!(source, candidate, parent, signal)
      } catch (error) {
        failure =
          "Architect review required. " + (error instanceof Error ? error.message : String(error))
      }
      signal.throwIfAborted()
      const current = await read()
      signal.throwIfAborted()
      if (!stillCurrent(current) || !sameObservedDeliveryPullRequest(candidate, current))
        throw new Error("The stack changed during verification. Re-read its current comparison.")
      return { current, failure }
    } finally {
      clearInterval(renewal)
    }
  }

  private async verifyRestackedRewrite(
    row: PrDeliveryRow,
    observation: PrDeliveryObservation,
    parent: string,
    targetID: string,
    ticket: string,
    controller: AbortController,
    signal: AbortSignal,
    read: () => Promise<PrDeliveryObservation>,
  ): Promise<RewriteVerification> {
    const result = await this.verifyRewriteCandidate(
      row,
      targetID,
      ticket,
      controller,
      observation,
      parent,
      signal,
      read,
      (current) =>
        current.head === observation.head &&
        current.base === observation.base &&
        current.baseRevision === observation.baseRevision &&
        restackedParent(row, current) === parent,
    )
    return {
      observation: {
        ...result.current,
        ...(result.failure && { rewriteFailure: { reason: result.failure } }),
      },
      verifiedRewrite: !result.failure,
    }
  }

  private async verifyPublicationRewrite(
    row: PrDeliveryRow,
    observation: PrDeliveryObservation,
    publicationAnchor: PublicationAnchorAdvance,
    parent: { number: number; branch: string; commit: string },
    targetID: string,
    ticket: string,
    controller: AbortController,
    signal: AbortSignal,
    read: () => Promise<PrDeliveryObservation>,
  ): Promise<RewriteVerification> {
    const currentAnchor = this.publicationAnchor(targetID)
    if (
      currentAnchor?.publicationID !== publicationAnchor.publicationID ||
      currentAnchor.expectedPublishedCommit !== publicationAnchor.expectedPublishedCommit ||
      currentAnchor.reviewedCommit !== publicationAnchor.reviewedCommit
    )
      return { observation, verifiedRewrite: false }
    const pullRequest = this.targets.target(targetID)?.target.pullRequest
    if (
      !pullRequest ||
      !sameObservedPullRequest(deliveryPullRequest(row), pullRequest, row.repository) ||
      !matchesPullRequestObservation(pullRequest, observation)
    )
      return { observation, verifiedRewrite: false }

    const result = await this.verifyRewriteCandidate(
      row,
      targetID,
      ticket,
      controller,
      observation,
      parent.commit,
      signal,
      read,
      (current) => {
        const currentParent = publicationRewriteParent(
          row,
          current,
          publicationAnchor.expectedPublishedCommit,
        )
        return (
          current.head === observation.head &&
          current.base === observation.base &&
          current.baseRevision === observation.baseRevision &&
          currentParent?.number === parent.number &&
          currentParent.branch === parent.branch &&
          currentParent.commit === parent.commit
        )
      },
      {
        ...row,
        reviewedHead: publicationAnchor.expectedPublishedCommit,
        pendingCommit: publicationAnchor.reviewedCommit,
      },
    )
    const verifiedRewrite = !result.failure
    return {
      observation: {
        ...result.current,
        ...(result.failure && { rewriteFailure: { reason: result.failure } }),
      },
      verifiedRewrite,
      ...(verifiedRewrite && { publicationAnchorAdvance: publicationAnchor }),
    }
  }

  private async verifyPublicationThenRestack(
    row: PrDeliveryRow,
    observation: PrDeliveryObservation,
    publicationAnchor: PublicationAnchorAdvance,
    publicationParent: { number: number; branch: string; commit: string },
    reviewedParent: string | undefined,
    targetID: string,
    ticket: string,
    controller: AbortController,
    signal: AbortSignal,
    read: () => Promise<PrDeliveryObservation>,
  ): Promise<RewriteVerification> {
    const publicationRecovery = await this.verifyPublicationRewrite(
      row,
      observation,
      publicationAnchor,
      publicationParent,
      targetID,
      ticket,
      controller,
      signal,
      read,
    )
    if (!publicationRecovery.observation.rewriteFailure || !reviewedParent)
      return publicationRecovery
    const reviewedRecovery = await this.verifyRestackedRewrite(
      row,
      observation,
      reviewedParent,
      targetID,
      ticket,
      controller,
      signal,
      read,
    )
    return reviewedRecovery.verifiedRewrite
      ? { ...reviewedRecovery, publicationAnchorAdvance: publicationAnchor }
      : reviewedRecovery
  }

  private async verifyObservationRewrite(
    row: PrDeliveryRow,
    observation: PrDeliveryObservation,
    publicationAnchor: PublicationAnchorAdvance | undefined,
    targetID: string,
    ticket: string,
    controller: AbortController,
    retryFailedRewrite: boolean,
    signal: AbortSignal,
    read: () => Promise<PrDeliveryObservation>,
  ): Promise<RewriteVerification> {
    // A queued reviewed descendant is not the commit GitHub rewrote.
    const publicationParent =
      publicationAnchor &&
      row.reviewedHead === publicationAnchor.reviewedCommit &&
      observation.head !== row.reviewedHead &&
      this.options.verifyRewrite
        ? publicationRewriteParent(row, observation, publicationAnchor.expectedPublishedCommit)
        : undefined
    const reviewedParent = this.options.verifyRewrite
      ? restackedParent(row, observation)
      : undefined
    const previous = row.observation
    const unchangedFailure = unchangedRewriteFailure(
      retryFailedRewrite,
      publicationParent,
      reviewedParent,
      previous,
      observation,
    )
    if (unchangedFailure)
      return {
        observation: unchangedFailure,
        verifiedRewrite: false,
      }
    if (publicationParent && publicationAnchor)
      return this.verifyPublicationThenRestack(
        row,
        observation,
        publicationAnchor,
        publicationParent,
        reviewedParent,
        targetID,
        ticket,
        controller,
        signal,
        read,
      )
    if (reviewedParent)
      return this.verifyRestackedRewrite(
        row,
        observation,
        reviewedParent,
        targetID,
        ticket,
        controller,
        signal,
        read,
      )
    return { observation, verifiedRewrite: false }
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
      this.scheduleNext()
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.lifetime.abort()
    for (const controller of this.inFlight.keys()) controller.abort()
    await Promise.all(this.inFlight.values())
    await this.running
  }

  private async run(): Promise<number> {
    await this.options.cleanWorkspace?.(this.now())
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
    if (this.options.deliverReviewAction && !this.stopped)
      await deliverDueReviewActions(
        this.options.repository,
        this.now,
        this.owner,
        this.leaseMs,
        this.lifetime.signal,
        this.options.deliverReviewAction,
        this.options.onReviewAction,
        this.options.commentJudge,
      ).catch((error: unknown) => {
        const signal = this.lifetime.signal
        if (!signal.aborted || error !== signal.reason) throw error
      })
    return targetIDs.length
  }

  private scheduleNext() {
    if (this.stopped) return
    const next = nextPrDeliveryWake(this.options.repository, !!this.options.deliverReviewAction)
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

  private async observe(
    targetID: string,
    ticket: string,
    explicit = false,
    signal?: AbortSignal,
    publicationAnchor?: PublicationAnchorAdvance,
    retryFailedRewrite = explicit,
  ): Promise<PrDeliveryRow> {
    const row = this.store.read(this.options.repository.projectDirectory, targetID)
    if (!row) throw new Error("The PR delivery target is not bound")
    const mergeDestination = this.options.repository.read((db) => readMergeAuthorityIn(db, row))
    const controller = new AbortController()
    const requestSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
    const previousParent = row.currentBelowPullRequest ?? row.lastBelowPullRequest
    const previousParentBranch =
      row.observation?.stack?.members.find((member) => member.number === previousParent)?.branch ??
      (row.observation?.landedParent?.number === previousParent
        ? row.observation?.landedParent?.branch
        : undefined) ??
      row.expectedBaseBranch
    const targetPolicy = this.targets.target(targetID)?.target.reviewPolicy
    const repoRules = this.options.repository.read((db) =>
      repositoryReviewIn(db, row.projectDirectory),
    )
    const requiredDraftChecks = [
      ...new Set([...(targetPolicy?.draftChecks ?? []), ...(repoRules.draftChecks ?? [])]),
    ]
    const policy: ReviewPolicy = {
      requiredChecks: [],
      requiredReviewers: [],
      requiredHumanApprovals: 0,
      ...targetPolicy,
      reviewApps: [
        ...new Set([...(targetPolicy?.reviewApps ?? []), ...(repoRules.reviewMentionApps ?? [])]),
      ],
      draftChecks: requiredDraftChecks,
    }
    const watchDraft = requiredDraftChecks.length > 0 || repoRules.retryTestJobs.length > 0
    const read = () =>
      this.options.host.observePullRequest(
        {
          directory: this.options.directory,
          remote: row.remote,
          repository: row.repository,
          pullRequestNumber: row.pullRequestNumber,
          ...(mergeDestination && { mergeDestination }),
          includeDraftReview: watchDraft,
          includeReview:
            explicit ||
            watchDraft ||
            (row.observation?.draft === false && row.observation.state === "OPEN"),
          ...(previousParent && {
            previousParent: { number: previousParent, branch: previousParentBranch },
          }),
        },
        AbortSignal.any([requestSignal, AbortSignal.timeout(this.timeoutMs)]),
      )
    const tracked = read()
      .then(async (observation) => {
        const rewrite = await this.verifyObservationRewrite(
          row,
          observation,
          publicationAnchor,
          targetID,
          ticket,
          controller,
          retryFailedRewrite,
          requestSignal,
          read,
        )
        observation = rewrite.observation
        requestSignal.throwIfAborted()
        const observed = this.options.repository.atomic((db) => {
          const timing = globalSettingsIn(db)
          const next: PrDeliveryObservation = {
            ...observation,
            now: this.now(),
            nextWakeAt:
              observation.state === "MERGED"
                ? null
                : this.now() +
                  (observation.state === "CLOSED"
                    ? 5 * 60_000
                    : observation.draft === false
                      ? timing.reviewPollSeconds * 1_000
                      : 60_000),
          }
          const observed = this.store.observe(
            this.options.repository.projectDirectory,
            targetID,
            next,
            row.version,
            rewrite.verifiedRewrite,
            rewrite.publicationAnchorAdvance,
            ticket,
          )
          const reviewChanged = observeReviewWatchIn(
            db,
            observed,
            next.review,
            policy,
            this.now(),
            timing,
          )
          this.options.onObserved?.(row, observed)
          if (
            reviewChanged ||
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
        const retry = this.options.repository.atomic((db) =>
          claimTestRetryIn(
            db,
            observed.projectDirectory,
            targetID,
            observed.reviewedHead,
            this.now(),
            Math.max(60_000, globalSettingsIn(db).reviewPollSeconds * 2_000),
          ),
        )
        if (retry) {
          try {
            if (!this.options.host.retryTestJob)
              throw new Error("The GitHub host cannot retry this job.")
            const result = await this.options.host.retryTestJob(
              {
                directory: this.options.directory,
                remote: row.remote,
                repository: row.repository,
                pullRequestNumber: row.pullRequestNumber,
              },
              observed.reviewedHead,
              retry,
              AbortSignal.any([requestSignal, AbortSignal.timeout(this.timeoutMs)]),
            )
            requestSignal.throwIfAborted()
            if (result === "workflow-active")
              this.options.repository.atomic((db) =>
                settleTestRetryIn(
                  db,
                  row.projectDirectory,
                  targetID,
                  observed.reviewedHead,
                  retry,
                  undefined,
                ),
              )
          } catch (error) {
            requestSignal.throwIfAborted()
            this.options.repository.atomic((db) => {
              const current = this.store.read(row.projectDirectory, targetID)
              if (!current || current.version !== observed.version) return
              settleTestRetryIn(
                db,
                row.projectDirectory,
                targetID,
                observed.reviewedHead,
                retry,
                String(error),
              )
              observeReviewWatchIn(db, current, observation.review, policy, this.now())
              this.options.repository.changed()
            })
          }
        }
        await this.enroll(observed, observation, policy, ticket, requestSignal)
        return observed
      })
      .catch((error) => {
        if (!requestSignal.aborted)
          retryPrDelivery(this.options.repository, targetID, this.now(), error, row.version, ticket)
        throw error
      })
      .finally(() => {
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

  private async enroll(
    row: PrDeliveryRow,
    observation: PrDeliveryObservation,
    policy: ReviewPolicy,
    ticket: string,
    signal: AbortSignal,
  ): Promise<void> {
    const target = this.targets.target(row.targetID)?.target
    const enroll = this.options.host.enrollPullRequest
    if (
      !target ||
      !enroll ||
      observation.state !== "OPEN" ||
      !observation.head ||
      !["standalone", "stacked"].includes(row.state) ||
      row.repository !== target.repository ||
      target.pullRequest?.number !== row.pullRequestNumber ||
      row.reviewedHead !== observation.head ||
      row.currentHead !== observation.head ||
      !observation.baseRevision ||
      row.currentBaseRevision !== observation.baseRevision ||
      row.currentBaseBranch !== observation.base ||
      row.expectedBaseBranch !== observation.base
    )
      return
    const reviewers = policy.requiredReviewers ?? []
    const apps = policy.reviewApps ?? []
    const draftChecks = Array.isArray(policy.draftChecks) ? policy.draftChecks : []
    const watch = this.options.repository.read((db) =>
      readReviewWatchIn(db, row.projectDirectory, row.targetID),
    )
    const mentionApps = watch?.mentionDue ?? []
    const attempted = watch?.enrollment?.head === observation.head ? watch.enrollment.attempted : []
    const appNames = new Set(apps.map((reviewer) => reviewer.toLowerCase().replace(/^@/, "")))
    const pendingReviewers = reviewers.filter(
      (reviewer) =>
        !attempted.includes(reviewer) && !appNames.has(reviewer.toLowerCase().replace(/^@/, "")),
    )
    const reviews = (observation.review?.reviews ?? []).filter(
      (review) =>
        review.commit &&
        review.author &&
        ["APPROVED", "COMMENTED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state),
    )
    const reviewed = reviews.filter((review) => review.commit === observation.head)
    const previous = reviews.filter((review) => review.commit !== observation.head)
    if (observation.draft && !policy.promoteDraft && !reviewers.length) return
    if (
      !observation.draft &&
      !pendingReviewers.length &&
      !mentionApps.length &&
      !watch?.enrollment?.failure
    )
      return
    let problem: string | undefined
    let requested: string[] = []
    let mentioned: string[] = []
    const canPromoteDraft = () =>
      this.options.repository.read((db) =>
        mayPromoteDraftIn(db, this.targets, row, observation, draftChecks),
      )
    try {
      const result = await enroll(
        {
          directory: this.options.directory,
          remote: row.remote,
          repository: row.repository,
          pullRequestNumber: row.pullRequestNumber,
          expectedHead: observation.head,
          expectedBaseBranch: row.expectedBaseBranch,
          expectedBaseRevision: observation.baseRevision,
          canPromoteDraft,
          canMentionApp: (login) =>
            this.options.repository.read((db) => {
              const current = readPrDeliveryIn(db, row.projectDirectory, row.targetID)
              const target = this.targets.targetIn(db, row.targetID)
              return (
                current?.version === row.version &&
                current.leaseOwner === ticket &&
                (current.leaseExpiresAt ?? 0) > this.now() &&
                target?.observedHead === row.reviewedHead &&
                target.target.baseBranch === row.expectedBaseBranch &&
                target.target.baseRevision === row.expectedBaseRevision &&
                repositoryReviewIn(db, row.projectDirectory).reviewMentionApps?.includes(login) ===
                  true
              )
            }),
          policy: {
            promoteDraft: policy.promoteDraft === true && canPromoteDraft(),
            draftChecks,
            mentionApps,
            reviewers: pendingReviewers,
            workflowReviewers: apps,
            reviewedReviewers: reviewed.map((review) => review.author!),
            previousReviewers: previous.map((review) => review.author!),
          },
        },
        AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]),
      )
      signal.throwIfAborted()
      requested = result.requestedReviewers
      mentioned = result.mentionedApps ?? []
      if (watch && policy.promoteDraft && result.missingChecks.length) {
        const timing = this.options.repository.read(globalSettingsIn)
        const due =
          watch.openedAt +
          (timing.reviewDiscoverySeconds + timing.reviewMissingGraceSeconds) * 1_000
        if (this.now() >= due) problem = "Missing draft checks: " + result.missingChecks.join(", ")
      }
    } catch (error) {
      signal.throwIfAborted()
      problem =
        "GitHub review setup failed: " + (error instanceof Error ? error.message : String(error))
    }
    if (requested.length || mentioned.length || watch?.enrollment?.failure !== problem) {
      this.options.repository.atomic((db) => {
        const current = this.store.read(row.projectDirectory, row.targetID)
        if (!current || current.version !== row.version) return
        if (requested.length || mentioned.length)
          markReviewEnrollmentIn(
            db,
            row.projectDirectory,
            row.targetID,
            observation.head,
            requested,
            mentioned,
            this.now(),
          )
        markReviewEnrollmentFailureIn(
          db,
          row.projectDirectory,
          row.targetID,
          observation.head,
          problem,
        )
        observeReviewWatchIn(db, current, observation.review, policy, this.now())
        this.options.repository.changed()
      })
    }
  }
}
