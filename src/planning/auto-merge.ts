import { landingCancelledIn } from "../runner/pr-delivery/landing-binding.ts"
import { repositoryReviewIn } from "../projects/settings.ts"
import type { TaskRepository } from "../storage.ts"
import {
  CodeReviewIntegrationTargetStore,
  type StoredIntegrationTarget,
} from "../code-review/integrations/target-store.ts"
import { githubPrDeliveryHost } from "../runner/pr-delivery/host.ts"
import type { PrReviewAction, PrReviewActionLease } from "../runner/pr-delivery/review-watch.ts"
import { observeReviewWatchIn, readReviewWatchIn } from "../runner/pr-delivery/review-watch.ts"
import { PrDeliveryStore } from "../runner/pr-delivery/store.ts"
import { StackControls } from "./stack-tool.ts"
import { stackHostCommand } from "../runner/stack-watch/host.ts"
import type { PrDeliveryHost } from "../runner/pr-delivery/host.ts"
import type { StackHostCommand } from "../runner/stack-watch/host.ts"
import {
  acceptAutoMergeFromReadback,
  acceptAutoMergeSubmission,
  cancelAutoMergeSubmissionIn,
  ownsAutoMergeSubmission,
  recordAutoMergeAttempt,
  type AutoMergeReadback,
  type AutoMergeSubmission,
} from "../runner/pr-delivery/auto-merge-attention.ts"

type AutoMergeInput = {
  repository: TaskRepository
  controls: StackControls
  directory: string
  action: PrReviewAction
  lease?: PrReviewActionLease
  host?: PrDeliveryHost
  command?: StackHostCommand
}

type AutoMergeContext = Omit<AutoMergeInput, "command"> & {
  target: StoredIntegrationTarget["target"]
  command: StackHostCommand
  signal?: AbortSignal
}

type StandaloneObservation = Awaited<ReturnType<PrDeliveryHost["observePullRequest"]>>

function assertLeaseCurrent(context: Pick<AutoMergeContext, "lease">) {
  context.lease?.assertCurrent()
}

function currentFacts(context: AutoMergeContext) {
  return context.repository.read((db) => ({
    delivery: new PrDeliveryStore(context.repository).read(
      context.repository.projectDirectory,
      context.target.id,
    ),
    watch: readReviewWatchIn(db, context.repository.projectDirectory, context.target.id),
  }))
}

function reviewActionIsCurrent(
  context: AutoMergeContext,
  current: ReturnType<typeof currentFacts>,
) {
  return (
    !context.repository.read((db) =>
      landingCancelledIn(
        db,
        context.repository.projectDirectory,
        context.target.id,
        context.action.taskID,
      ),
    ) &&
    current.watch?.actionID === context.action.id &&
    current.watch.state === "mergeReady" &&
    current.watch.head === context.action.head &&
    current.delivery?.currentHead === context.action.head &&
    current.delivery.currentBaseBranch === current.watch.base &&
    current.delivery.currentBaseRevision === current.watch.baseRevision
  )
}

function mergeMethod(context: AutoMergeContext) {
  return allowedMergeMethod(
    context.command,
    context.directory,
    context.target.repository!,
    context.repository.read(
      (db) => repositoryReviewIn(db, context.repository.projectDirectory).autoMergeMethod,
    ),
    context.signal,
  )
}

export async function autoMergeReviewAction(
  input: AutoMergeInput,
): Promise<"submitted" | "manual" | "retry"> {
  if (input.action.kind !== "mergeReady") return "manual"
  input.lease?.assertCurrent()
  const stored = new CodeReviewIntegrationTargetStore(input.repository).targetForTask(
    input.action.taskID,
  )
  const target = stored?.target
  if (!target || target.mergePolicy !== "auto" || !target.repository || !target.remote)
    return "manual"
  if (target.id !== input.action.targetID || stored.observedHead !== input.action.head)
    return "retry"

  const context: AutoMergeContext = {
    ...input,
    target,
    command: input.command ?? stackHostCommand,
    signal: input.lease?.signal,
  }
  const current = currentFacts(context)
  if (!reviewActionIsCurrent(context, current)) return "retry"
  if (current.delivery?.state === "stacked") return mergeStackedReviewAction(context)
  if (current.delivery?.state !== "standalone") {
    // A delivery-first restart can confirm this head's submission before the
    // action re-runs; the landed merge already has its record.
    if (
      current.delivery?.state === "merged" &&
      ownsAutoMergeSubmission(context.repository, submissionFor(context))
    )
      return "submitted"
    return "retry"
  }
  return mergeStandaloneReviewAction(context)
}

async function mergeStackedReviewAction(
  context: AutoMergeContext,
): Promise<"submitted" | "manual" | "retry"> {
  const method = await mergeMethod(context)
  assertLeaseCurrent(context)
  if (!method) return "manual"
  const result = await context.controls.call(
    {
      action: "merge",
      taskID: context.action.taskID,
      mergeMethod: method,
      authorized: true,
      actionID: context.action.id,
    },
    {
      sessionID: "runtime-review-watch",
      reviewActionLease: context.lease,
    },
  )
  assertLeaseCurrent(context)
  if (result.status === "merge-requested") return "submitted"
  if (result.status !== "unavailable" || !result.standalone) return "manual"
  return "retry"
}

function submissionFor(context: AutoMergeContext): AutoMergeSubmission {
  return {
    actionID: context.action.id,
    taskID: context.action.taskID,
    targetID: context.action.targetID,
    repository: context.target.repository!,
    pullRequestNumber: context.action.pullRequestNumber,
    head: context.action.head,
  }
}

function recoveryReadback(observed: StandaloneObservation): AutoMergeReadback {
  return {
    repository: observed.repository,
    pullRequestNumber: observed.pullRequestNumber,
    head: observed.head,
    state: observed.state,
    mergedAt: observed.mergedAt,
    mergeCommit: observed.mergeCommit ?? null,
    ...(observed.review && {
      autoMergeEnabled: observed.review.autoMergeEnabled,
      autoMergeEnabledAt: observed.review.autoMergeEnabledAt,
    }),
  }
}

async function mergeStandaloneReviewAction(
  context: AutoMergeContext,
): Promise<"submitted" | "manual" | "retry"> {
  const pullRequest = context.target.pullRequest
  if (!pullRequest?.number) return "manual"
  const beforeObservation = currentFacts(context)
  if (!reviewActionIsCurrent(context, beforeObservation)) return "retry"
  assertLeaseCurrent(context)
  const host = context.host ?? githubPrDeliveryHost()
  const observed = await host.observePullRequest(
    {
      directory: context.directory,
      remote: context.target.remote!,
      repository: context.target.repository!,
      pullRequestNumber: pullRequest.number,
      includeReview: true,
    },
    context.signal,
  )
  assertLeaseCurrent(context)
  const review = observed.review
  const submission = submissionFor(context)
  if (!review || !matchesStandaloneReview(context, beforeObservation, observed, pullRequest.number))
    // The reviewed head may have landed while its acknowledgement was lost;
    // only the exact readback of a persisted submission recovers it. A
    // delivery-first confirmation already holds this head's submission.
    return recoverLostAcknowledgement(context, submission, observed) ||
      ownsAutoMergeSubmission(context.repository, submission)
      ? "submitted"
      : "retry"
  if (review.autoMergeEnabled === true) return reconcileLiveAutoMerge(context, submission, observed)
  if (review.autoMergeEnabled !== false) return "retry"
  // GitHub reports no deferred auto-merge on this head, so any prior LAZERS
  // submission for it was declined. Clear the record before submitting again.
  cancelStandaloneAutoMerge(context)
  if (review.autoMergeAllowed === true) {
    const deferred = await submitStandaloneMerge(context, host, pullRequest.number, observed)
    if (deferred !== "declined") return deferred
    // GitHub did not take the deferred request, so an otherwise eligible
    // target still receives an ordinary immediate merge instead of waiting.
  }
  return submitImmediateMerge(context, host, pullRequest.number, observed)
}

function recoverLostAcknowledgement(
  context: AutoMergeContext,
  submission: AutoMergeSubmission,
  observed: StandaloneObservation,
): boolean {
  return acceptAutoMergeFromReadback(context.repository, submission, recoveryReadback(observed))
}

function reconcileLiveAutoMerge(
  context: AutoMergeContext,
  submission: AutoMergeSubmission,
  observed: StandaloneObservation,
): "submitted" | "manual" {
  if (ownsAutoMergeSubmission(context.repository, submission)) return "submitted"
  return recoverLostAcknowledgement(context, submission, observed) ? "submitted" : "manual"
}

function cancelStandaloneAutoMerge(context: AutoMergeContext): void {
  context.repository.atomic((db) =>
    cancelAutoMergeSubmissionIn(
      db,
      context.repository.projectDirectory,
      context.target.id,
      context.action.head,
    ),
  )
}

function matchesStandaloneReview(
  context: AutoMergeContext,
  beforeObservation: ReturnType<typeof currentFacts>,
  observed: Awaited<ReturnType<PrDeliveryHost["observePullRequest"]>>,
  pullRequestNumber: number,
) {
  return (
    observed.state === "OPEN" &&
    observed.draft === false &&
    observed.stackStatus === "standalone" &&
    observed.repository === context.target.repository &&
    observed.pullRequestNumber === pullRequestNumber &&
    observed.head === context.action.head &&
    observed.base === beforeObservation.watch!.base &&
    (observed.baseRevision ?? null) === beforeObservation.watch!.baseRevision &&
    observed.review?.head === context.action.head
  )
}

type StandaloneMergeGate =
  | {
      status: "ready"
      submission: AutoMergeSubmission
      method: "squash" | "merge" | "rebase"
    }
  | { status: "manual" }
  | { status: "retry" }

/**
 * Re-verifies every merge gate immediately before a standalone submission and
 * records the submission intent. A declined or ineligible target never reaches
 * a merge command, so no attribution record can claim its merge.
 */
async function prepareStandaloneMerge(
  context: AutoMergeContext,
  observed: StandaloneObservation,
): Promise<StandaloneMergeGate> {
  if (!refreshMergeReadyAction(context, observed)) return { status: "retry" }
  assertLeaseCurrent(context)
  const method = await mergeMethod(context)
  assertLeaseCurrent(context)
  if (!method) return { status: "manual" }
  if (
    new CodeReviewIntegrationTargetStore(context.repository).targetForTask(context.action.taskID)
      ?.target.mergePolicy !== "auto"
  )
    return { status: "manual" }
  const current = currentFacts(context)
  if (current.delivery?.state !== "standalone" || !reviewActionIsCurrent(context, current))
    return { status: "retry" }
  assertLeaseCurrent(context)
  const submission = submissionFor(context)
  if (!recordAutoMergeAttempt(context.repository, submission)) return { status: "retry" }
  return { status: "ready", submission, method }
}

async function submitStandaloneMerge(
  context: AutoMergeContext,
  host: PrDeliveryHost,
  pullRequestNumber: number,
  observed: StandaloneObservation,
): Promise<"submitted" | "manual" | "retry" | "declined"> {
  const gate = await prepareStandaloneMerge(context, observed)
  if (gate.status !== "ready") return gate.status
  assertLeaseCurrent(context)
  const submitted = await context.command(
    context.directory,
    "gh",
    [
      "pr",
      "merge",
      String(pullRequestNumber),
      "--auto",
      "--match-head-commit",
      context.action.head,
      `--${gate.method}`,
      "--repo",
      context.target.repository!,
    ],
    context.signal,
  )
  assertLeaseCurrent(context)
  return reconcileStandaloneAutoMerge(
    context,
    host,
    pullRequestNumber,
    gate.submission,
    submitted.code === 0,
  )
}

function refreshMergeReadyAction(
  context: AutoMergeContext,
  observed: StandaloneObservation,
): boolean {
  const refreshed = context.repository.atomic((db) => {
    const delivery = new PrDeliveryStore(context.repository).read(
      context.repository.projectDirectory,
      context.target.id,
    )
    if (delivery?.state !== "standalone") return undefined
    observeReviewWatchIn(
      db,
      delivery,
      observed.review!,
      context.target.reviewPolicy ?? undefined,
      Date.now(),
    )
    return readReviewWatchIn(db, context.repository.projectDirectory, context.target.id)
  })
  return Boolean(
    refreshed && refreshed.actionID === context.action.id && refreshed.state === "mergeReady",
  )
}

/**
 * Reads GitHub back after a deferred submission. A CLI acknowledgement accepts
 * the record directly; a lost acknowledgement recovers only from the exact
 * readback of the submitted head. A declined readback cancels the record so
 * the caller can fall through to an ordinary immediate merge.
 */
async function reconcileStandaloneAutoMerge(
  context: AutoMergeContext,
  host: PrDeliveryHost,
  pullRequestNumber: number,
  submission: AutoMergeSubmission,
  acked: boolean,
): Promise<"submitted" | "manual" | "declined" | "retry"> {
  const after = await host.observePullRequest(
    {
      directory: context.directory,
      remote: context.target.remote!,
      repository: context.target.repository!,
      pullRequestNumber,
      includeReview: true,
    },
    context.signal,
  )
  assertLeaseCurrent(context)
  if (after.state === "MERGED")
    return acceptStandaloneReadback(context, submission, after, acked) ? "submitted" : "retry"
  const current = currentFacts(context)
  if (
    current.delivery?.state !== "standalone" ||
    !reviewActionIsCurrent(context, current) ||
    !matchesStandaloneReview(context, current, after, pullRequestNumber)
  )
    return "retry"
  if (after.review!.autoMergeEnabled === true)
    return acceptStandaloneReadback(context, submission, after, acked) ? "submitted" : "manual"
  if (after.review!.autoMergeEnabled === false) {
    cancelStandaloneAutoMerge(context)
    return "declined"
  }
  return "retry"
}

/**
 * A CLI acknowledgement accepts the deferred request directly; a lost
 * acknowledgement recovers only from the exact readback of the submitted head.
 */
function acceptStandaloneReadback(
  context: AutoMergeContext,
  submission: AutoMergeSubmission,
  observed: StandaloneObservation,
  acked: boolean,
): boolean {
  if (acked)
    return acceptAutoMergeSubmission(
      context.repository,
      submission,
      observed.review?.autoMergeEnabledAt ?? null,
    )
  return recoverLostAcknowledgement(context, submission, observed)
}

/**
 * Submits an ordinary immediate merge against the exact reviewed head for a
 * target GitHub will not merge on its own. The command failure case never
 * attributes a merge: a non-zero exit means this submission did not land, so
 * the record is cancelled instead of confirmed.
 */
async function submitImmediateMerge(
  context: AutoMergeContext,
  host: PrDeliveryHost,
  pullRequestNumber: number,
  observed: StandaloneObservation,
): Promise<"submitted" | "manual" | "retry"> {
  const gate = await prepareStandaloneMerge(context, observed)
  if (gate.status !== "ready") return gate.status
  assertLeaseCurrent(context)
  const merged = await context.command(
    context.directory,
    "gh",
    [
      "pr",
      "merge",
      String(pullRequestNumber),
      "--match-head-commit",
      context.action.head,
      `--${gate.method}`,
      "--repo",
      context.target.repository!,
    ],
    context.signal,
  )
  assertLeaseCurrent(context)
  if (merged.code === 0)
    return acceptAutoMergeSubmission(context.repository, gate.submission) ? "submitted" : "retry"
  await reconcileFailedImmediateMerge(context, host, pullRequestNumber)
  return "retry"
}

async function reconcileFailedImmediateMerge(
  context: AutoMergeContext,
  host: PrDeliveryHost,
  pullRequestNumber: number,
): Promise<void> {
  try {
    await host.observePullRequest(
      {
        directory: context.directory,
        remote: context.target.remote!,
        repository: context.target.repository!,
        pullRequestNumber,
        includeReview: true,
      },
      context.signal,
    )
  } catch {
    // The command exited non-zero: the submission provably did not land, so
    // its record is cancelled even without a readback. An abort still
    // propagates after the cancellation.
    cancelStandaloneAutoMerge(context)
    context.signal?.throwIfAborted()
    return
  }
  assertLeaseCurrent(context)
  // A clean non-zero exit is affirmative evidence the merge did not land, so
  // every readback outcome cancels the record: a merge LAZERS did not submit
  // is never confirmed, whether it lands later or landed from another actor.
  cancelStandaloneAutoMerge(context)
}

function repositoryPath(repository: string): { host: string; path: string } {
  const parsed = repository.match(/^([^/]+)\/(.+)$/)
  if (!parsed) throw new Error("The selected GitHub repository is invalid")
  return { host: parsed[1]!, path: parsed[2]! }
}

async function allowedMergeMethod(
  command: StackHostCommand,
  directory: string,
  repository: string,
  preferred?: "squash" | "merge" | "rebase",
  signal?: AbortSignal,
) {
  const { host: githubHost, path } = repositoryPath(repository)
  const repoFacts = await command(
    directory,
    "gh",
    [
      "api",
      "--hostname",
      githubHost,
      `repos/${path}`,
      "--jq",
      "{allow_squash_merge,allow_merge_commit,allow_rebase_merge}",
    ],
    signal,
  )
  signal?.throwIfAborted()
  if (repoFacts.code !== 0) throw new Error("GitHub merge methods are unavailable")
  let methods: {
    allow_squash_merge?: boolean
    allow_merge_commit?: boolean
    allow_rebase_merge?: boolean
  }
  try {
    methods = JSON.parse(repoFacts.stdout) as typeof methods
  } catch {
    throw new Error("GitHub merge methods are unavailable")
  }
  const supported = {
    squash: methods.allow_squash_merge,
    merge: methods.allow_merge_commit,
    rebase: methods.allow_rebase_merge,
  }
  if (preferred) return supported[preferred] ? preferred : undefined
  return (["squash", "merge", "rebase"] as const).find((method) => supported[method])
}
