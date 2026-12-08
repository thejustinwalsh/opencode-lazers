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
import type { Database } from "bun:sqlite"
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
  readPrDeliveryIn,
  restackedParent,
  type PrDeliveryInput,
  type PrDeliveryObservation,
  type PrDeliveryRow,
  type PublicationAnchorAdvance,
} from "./store.ts"
import type { PrDeliveryHost } from "./host.ts"
import type { RewriteSource } from "./restack.ts"
import { readSelectedStackForTargetIn } from "../stack-watch/store.ts"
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
  ) => Promise<"delivered" | "retry">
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

function hasOutstandingPrCheckSpecialistIn(
  db: Database,
  projectDirectory: string,
  targetID: string,
  taskID: string,
  pullRequestNumber: number,
  head: string,
): boolean {
  const schema = db
    .query<{ tables: number }, []>(
      `SELECT count(*) AS tables FROM sqlite_master
       WHERE type='table' AND name IN ('runner_pr_check_decisions','runner_plans','runner_nodes')`,
    )
    .get()
  if (schema?.tables !== 3)
    return false
  return Boolean(
    db
      .query(
        `SELECT 1 FROM runner_pr_check_decisions d
         JOIN runner_plans p
           ON p.id=json_extract(d.response,'$.planID')
          AND p.project_directory=d.project_directory
         JOIN runner_nodes n
           ON n.plan_id=p.id
          AND n.task_id=json_extract(d.response,'$.specialistTaskID')
         WHERE d.project_directory=? AND d.target_id=?
           AND d.action_id=json_extract(d.action_json,'$.id')
           AND json_extract(d.action_json,'$.kind')='checkFailed'
           AND json_extract(d.action_json,'$.targetID')=?
           AND json_extract(d.action_json,'$.taskID')=?
           AND json_extract(d.action_json,'$.pullRequestNumber')=?
           AND json_extract(d.response,'$.actionID')=d.action_id
           AND json_extract(d.response,'$.taskID')=?
           AND json_extract(d.response,'$.outcome') IN ('request-audit','request-verification')
           AND json_extract(d.response,'$.specialistTaskID') IS NOT NULL
           AND json_extract(d.response,'$.planID') IS NOT NULL
           AND json_extract(d.response,'$.commit')=?
           AND p.state NOT IN ('cleaning','cleanup-blocked','integrated','cancelled','failed','exhausted')
           AND n.state NOT IN ('failed','cancelled','exhausted','incorporated')
         LIMIT 1`,
      )
      .get(
        projectDirectory,
        targetID,
        targetID,
        taskID,
        pullRequestNumber,
        taskID,
        head,
      ),
  )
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

  setCommentJudge(judge: CommentJudge) {
    this.options.commentJudge = judge
  }

  private selectedStackFor(row: PrDeliveryRow) {
    return this.options.repository.read((db) => {
      const selected = readSelectedStackForTargetIn(db, row.projectDirectory, row.targetID)
      const stored = this.targets.targetIn(db, row.targetID)
      const target = stored?.target
      const member = selected?.members.find(
        (entry) => entry.number === row.pullRequestNumber,
      )
      if (
        !selected ||
        !stored ||
        selected.taskID !== row.taskID ||
        selected.pullRequestNumber !== row.pullRequestNumber ||
        selected.remote !== row.remote ||
        selected.repository !== row.repository ||
        !member ||
        member.branch !== row.branch ||
        member.head !== row.reviewedHead ||
        (member.base !== undefined && member.base !== row.expectedBaseBranch) ||
        !target ||
        target.remote !== row.remote ||
        target.repository !== row.repository ||
        target.branch !== row.branch ||
        target.baseBranch !== row.expectedBaseBranch ||
        target.baseRevision !== row.expectedBaseRevision ||
        stored.observedHead !== row.reviewedHead ||
        !(target.landingTaskID === row.taskID || target.taskIDs.includes(row.taskID)) ||
        !sameObservedPullRequest(
          deliveryPullRequest(row),
          target.pullRequest,
          row.repository,
        )
      )
        return undefined
      return {
        taskID: row.taskID,
        targetID: row.targetID,
        repository: row.repository,
        stackNumber: selected.stackNumber,
        trunk: selected.trunk,
        pullRequestNumber: row.pullRequestNumber,
        branch: row.branch,
        head: row.reviewedHead,
      }
    })
  }

  private mergeDestinationFor(
    row: PrDeliveryRow,
    selectedStack: ReturnType<PrDeliveryService["selectedStackFor"]>,
  ) {
    return this.options.repository.read((db) => {
      const stored = this.targets.targetIn(db, row.targetID)
      const target = stored?.target
      if (
        !stored ||
        !target ||
        target.remote !== row.remote ||
        target.repository !== row.repository ||
        target.branch !== row.branch ||
        target.baseBranch !== row.expectedBaseBranch ||
        target.baseRevision !== row.expectedBaseRevision ||
        stored.observedHead !== row.reviewedHead ||
        !(target.landingTaskID === row.taskID || target.taskIDs.includes(row.taskID)) ||
        !sameObservedPullRequest(
          deliveryPullRequest(row),
          target.pullRequest,
          row.repository,
        )
      )
        return undefined
      const destinationBranch = selectedStack?.trunk ?? row.expectedBaseBranch
      return {
        taskID: row.taskID,
        targetID: row.targetID,
        repository: row.repository,
        pullRequestNumber: row.pullRequestNumber,
        branch: row.branch,
        head: row.reviewedHead,
        destinationBranch,
      }
    })
  }

  private mayPromoteDraft(row: PrDeliveryRow, observation: PrDeliveryObservation): boolean {
    if (
      observation.authoritative !== true ||
      observation.state !== "OPEN" ||
      observation.draft !== true ||
      !observation.baseRevision ||
      observation.repository !== row.repository ||
      observation.pullRequestNumber !== row.pullRequestNumber ||
      observation.branch !== row.branch ||
      observation.head !== row.reviewedHead ||
      observation.base !== row.expectedBaseBranch
    )
      return false
    return this.options.repository.read((db) => {
      const current = readPrDeliveryIn(db, row.projectDirectory, row.targetID)
      const stored = this.targets.targetIn(db, row.targetID)
      const target = stored?.target
      const publication = db
        .query<
          {
            state: string
            taskID: string
            remote: string
            repository: string
            headBranch: string
            reviewedCommit: string
            publishedCommit: string | null
          },
          [string, string]
        >(
          `SELECT state,task_id AS taskID,remote,repository,head_branch AS headBranch,
                  reviewed_commit AS reviewedCommit,published_commit AS publishedCommit
           FROM runner_publications WHERE project_directory=? AND target_id=? LIMIT 1`,
        )
        .get(row.projectDirectory, row.targetID)
      if (
        !current ||
        !stored ||
        !publication ||
        publication.taskID !== row.taskID ||
        publication.remote !== row.remote ||
        publication.repository !== row.repository ||
        publication.headBranch !== row.branch ||
        !["queued", "publishing", "published"].includes(publication.state) ||
        (publication.state === "published"
          ? !publication.publishedCommit ||
            publication.publishedCommit !== publication.reviewedCommit
          : publication.reviewedCommit !== observation.head) ||
        current.taskID !== row.taskID ||
        current.repository !== observation.repository ||
        current.pullRequestNumber !== observation.pullRequestNumber ||
        current.branch !== observation.branch ||
        current.reviewedHead !== observation.head ||
        current.currentHead !== observation.head ||
        current.currentBaseBranch !== observation.base ||
        current.currentBaseRevision !== observation.baseRevision ||
        !["standalone", "stacked"].includes(current.state) ||
        !target ||
        target.repository !== observation.repository ||
        target.remote !== row.remote ||
        target.branch !== observation.branch ||
        target.baseBranch !== observation.base ||
        target.baseRevision !== row.expectedBaseRevision ||
        stored.observedHead !== observation.head ||
        target.pullRequest?.number !== observation.pullRequestNumber ||
        !(target.landingTaskID === row.taskID || target.taskIDs.includes(row.taskID)) ||
        !sameObservedPullRequest(
          deliveryPullRequest(row),
          target.pullRequest,
          observation.repository,
        ) ||
        hasOutstandingPrCheckSpecialistIn(
          db,
          row.projectDirectory,
          row.targetID,
          row.taskID,
          row.pullRequestNumber,
          observation.head,
        )
      )
        return false
      return true
    })
  }

  get signal(): AbortSignal {
    return this.lifetime.signal
  }

  async reconcileTaskPR(targetID: string, signal?: AbortSignal): Promise<PrDeliveryRow> {
    if (this.stopped) throw new Error("PR delivery reconciliation is stopped")
    signal?.throwIfAborted()
    const active = this.inFlightTargets.get(targetID)
    if (active) return waitForSignal(active, signal)
    const operation = this.reconcileTaskPROnce(targetID, signal, this.publicationAnchor(targetID))
    this.inFlightTargets.set(targetID, operation)
    const clear = () => {
      if (this.inFlightTargets.get(targetID) === operation) this.inFlightTargets.delete(targetID)
    }
    operation.then(clear, clear)
    return waitForSignal(operation, signal)
  }

  private async reconcileTaskPROnce(
    targetID: string,
    signal?: AbortSignal,
    publicationAnchor?: PublicationAnchorAdvance,
  ): Promise<PrDeliveryRow> {
    const input = this.inputForTarget(targetID)
    if (!input) throw new Error("The integration target has no bound GitHub pull request")
    this.store.bind(input)
    const ticket = this.owner + "/" + randomUUID()
    if (!claimPrDelivery(this.options.repository, targetID, this.now(), this.leaseMs, ticket))
      throw new Error("The PR reconciliation was claimed by another runtime")
    return this.observe(targetID, ticket, true, signal, publicationAnchor)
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
    explicit: boolean,
    signal: AbortSignal,
    read: () => Promise<PrDeliveryObservation>,
  ): Promise<RewriteVerification> {
    const previous = row.observation
    if (
      !explicit &&
      previous?.rewriteFailure?.reason &&
      previous.head === observation.head &&
      previous.base === observation.base &&
      previous.baseRevision === observation.baseRevision
    )
      return {
        observation: { ...observation, rewriteFailure: previous.rewriteFailure },
        verifiedRewrite: false,
      }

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

  private async verifyObservationRewrite(
    row: PrDeliveryRow,
    observation: PrDeliveryObservation,
    publicationAnchor: PublicationAnchorAdvance | undefined,
    targetID: string,
    ticket: string,
    controller: AbortController,
    explicit: boolean,
    signal: AbortSignal,
    read: () => Promise<PrDeliveryObservation>,
  ): Promise<RewriteVerification> {
    const parent = restackedParent(row, observation)
    if (parent && this.options.verifyRewrite)
      return this.verifyRestackedRewrite(
        row,
        observation,
        parent,
        targetID,
        ticket,
        controller,
        explicit,
        signal,
        read,
      )
    if (
      publicationAnchor &&
      observation.head !== publicationAnchor.reviewedCommit &&
      this.options.verifyRewrite
    ) {
      const recoveryParent = publicationRewriteParent(
        row,
        observation,
        publicationAnchor.expectedPublishedCommit,
      )
      if (recoveryParent)
        return this.verifyPublicationRewrite(
          row,
          observation,
          publicationAnchor,
          recoveryParent,
          targetID,
          ticket,
          controller,
          signal,
          read,
        )
    }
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
  ): Promise<PrDeliveryRow> {
    const row = this.store.read(this.options.repository.projectDirectory, targetID)
    if (!row) throw new Error("The PR delivery target is not bound")
    const selectedStack = this.selectedStackFor(row)
    const mergeDestination = this.mergeDestinationFor(row, selectedStack)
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
          ...(selectedStack && { selectedStack }),
          ...(mergeDestination && { mergeDestination }),
          includeDraftReview: watchDraft,
          includeReview:
            explicit ||
            watchDraft ||
            (row.observation?.draft === false && row.observation.state === "OPEN"),
          ...(previousParent && {
            previousParent: { number: previousParent, branch: previousParentBranch },
          }),
          ...((selectedStack?.stackNumber ?? row.currentStackNumber ?? row.lastStackNumber)
            ? {
                expectedStackNumber:
                  selectedStack?.stackNumber ?? row.currentStackNumber ?? row.lastStackNumber!,
              }
            : {}),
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
          explicit,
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
        await this.enroll(observed, observation, policy, requestSignal)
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
    if (!policy.promoteDraft && !reviewers.length) return
    const watch = this.options.repository.read((db) =>
      readReviewWatchIn(db, row.projectDirectory, row.targetID),
    )
    const attempted = watch?.enrollment?.head === observation.head ? watch.enrollment.attempted : []
    const appNames = new Set(apps.map((reviewer) => reviewer.toLowerCase().replace(/^@/, "")))
    const pendingReviewers = reviewers.filter(
      (reviewer) =>
        !attempted.includes(reviewer) && !appNames.has(reviewer.toLowerCase().replace(/^@/, "")),
    )
    const reviewed = (observation.review?.reviews ?? [])
      .filter(
        (review) =>
          review.commit === observation.head &&
          review.author &&
          ["APPROVED", "COMMENTED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state),
      )
      .map((review) => review.author!)
    if (!observation.draft && !pendingReviewers.length && !watch?.enrollment?.failure) return
    let problem: string | undefined
    let requested: string[] = []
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
          canPromoteDraft: () => this.mayPromoteDraft(row, observation),
          policy: {
            promoteDraft: policy.promoteDraft === true && this.mayPromoteDraft(row, observation),
            draftChecks,
            reviewers: pendingReviewers,
            workflowReviewers: apps,
            reviewedReviewers: reviewed,
          },
        },
        signal,
      )
      signal.throwIfAborted()
      requested = result.requestedReviewers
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
    if (requested.length || watch?.enrollment?.failure !== problem) {
      this.options.repository.atomic((db) => {
        const current = this.store.read(row.projectDirectory, row.targetID)
        if (!current || current.version !== row.version) return
        if (requested.length)
          markReviewEnrollmentIn(
            db,
            row.projectDirectory,
            row.targetID,
            observation.head,
            requested,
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
