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

function reviewActionIsCurrent(
  context: AutoMergeContext,
  current: ReturnType<typeof currentFacts>,
) {
  return (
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
  if (current.delivery?.state !== "standalone") return "retry"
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
  if (result.status === "merge-requested") {
    return result.merge.submittedMembers.some(
      (member) =>
        member.number === context.action.pullRequestNumber && member.head === context.action.head,
    )
      ? "submitted"
      : "retry"
  }
  if (result.status !== "unavailable" || !result.standalone) return "manual"
  return "retry"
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
  if (!review || !matchesStandaloneReview(context, beforeObservation, observed, pullRequest.number))
    return "retry"
  const submission = submissionFor(context)
  if (review.autoMergeEnabled === true) {
    if (ownsAutoMergeSubmission(context.repository, submission)) return "submitted"
    return acceptAutoMergeFromReadback(
      context.repository,
      submission,
      review.autoMergeEnabledAt ?? null,
    )
      ? "submitted"
      : "manual"
  }
  if (review.autoMergeEnabled !== false) return "retry"
  context.repository.atomic((db) =>
    cancelAutoMergeSubmissionIn(
      db,
      context.repository.projectDirectory,
      context.target.id,
      context.action.head,
    ),
  )
  if (review.autoMergeAllowed !== true) return "manual"
  return submitStandaloneMerge(context, host, pullRequest.number, observed)
}

function matchesStandaloneReview(
  context: AutoMergeContext,
  beforeObservation: ReturnType<typeof currentFacts>,
  observed: Awaited<ReturnType<PrDeliveryHost["observePullRequest"]>>,
  pullRequestNumber: number,
) {
  return (
    observed.authoritative === true &&
    observed.state === "OPEN" &&
    observed.draft === false &&
    observed.stackStatus === "standalone" &&
    observed.repository === context.target.repository &&
    observed.pullRequestNumber === pullRequestNumber &&
    observed.head === context.action.head &&
    observed.base === beforeObservation.watch!.base &&
    (observed.baseRevision ?? null) === beforeObservation.watch!.baseRevision &&
    observed.review?.head === context.action.head &&
    observed.review.complete === true
  )
}

async function submitStandaloneMerge(
  context: AutoMergeContext,
  host: PrDeliveryHost,
  pullRequestNumber: number,
  observed: Awaited<ReturnType<PrDeliveryHost["observePullRequest"]>>,
): Promise<"submitted" | "manual" | "retry"> {
  if (!refreshMergeReadyAction(context, observed)) return "retry"
  assertLeaseCurrent(context)
  const method = await mergeMethod(context)
  assertLeaseCurrent(context)
  if (!method) return "manual"
  if (
    new CodeReviewIntegrationTargetStore(context.repository).targetForTask(context.action.taskID)
      ?.target.mergePolicy !== "auto"
  )
    return "manual"
  const current = currentFacts(context)
  if (current.delivery?.state !== "standalone" || !reviewActionIsCurrent(context, current))
    return "retry"
  return issueStandaloneAutoMerge(context, host, pullRequestNumber, method)
}

function refreshMergeReadyAction(
  context: AutoMergeContext,
  observed: Awaited<ReturnType<PrDeliveryHost["observePullRequest"]>>,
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

async function issueStandaloneAutoMerge(
  context: AutoMergeContext,
  host: PrDeliveryHost,
  pullRequestNumber: number,
  method: "merge" | "squash" | "rebase",
): Promise<"submitted" | "manual" | "retry"> {
  const submission = submissionFor(context)
  if (!recordAutoMergeAttempt(context.repository, submission)) return "manual"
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
      `--${method}`,
      "--repo",
      context.target.repository!,
    ],
    context.signal,
  )
  if (submitted.code === 0)
    return acceptAcknowledgedAutoMerge(context, submission) ? "submitted" : "retry"
  return reconcileStandaloneAutoMergeReadback(context, host, pullRequestNumber, submission)
}

function acceptAcknowledgedAutoMerge(
  context: AutoMergeContext,
  submission: AutoMergeSubmission,
): boolean {
  const accepted = acceptAutoMergeSubmission(context.repository, submission)
  assertLeaseCurrent(context)
  return accepted
}

async function reconcileStandaloneAutoMergeReadback(
  context: AutoMergeContext,
  host: PrDeliveryHost,
  pullRequestNumber: number,
  submission: AutoMergeSubmission,
): Promise<"submitted" | "manual" | "retry"> {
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
  const afterFacts = currentFacts(context)
  if (
    !reviewActionIsCurrent(context, afterFacts) ||
    !matchesStandaloneReview(context, afterFacts, after, pullRequestNumber)
  )
    return "retry"
  if (after.review?.autoMergeEnabled === false)
    context.repository.atomic((db) =>
      cancelAutoMergeSubmissionIn(
        db,
        context.repository.projectDirectory,
        context.target.id,
        context.action.head,
      ),
    )
  if (after.review?.autoMergeEnabled === true)
    return acceptAutoMergeFromReadback(
      context.repository,
      submission,
      after.review.autoMergeEnabledAt ?? null,
    )
      ? "submitted"
      : "manual"
  return "retry"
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
