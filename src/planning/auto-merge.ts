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

function mergeMethod(context: AutoMergeContext, standalone = false) {
  return allowedMergeMethod(
    context.command,
    context.directory,
    context.target.repository!,
    context.repository.read(
      (db) => repositoryReviewIn(db, context.repository.projectDirectory).autoMergeMethod,
    ),
    context.signal,
    standalone,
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
    // Defensive for direct-store callers. The service confirms the ledger
    // and tears down the action in the same observation transaction.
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
  const { method } = await mergeMethod(context)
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

async function mergeStandaloneReviewAction(
  context: AutoMergeContext,
): Promise<"submitted" | "manual" | "retry"> {
  const pullRequest = context.target.pullRequest
  if (!pullRequest?.number) return "manual"
  const beforeObservation = currentFacts(context)
  if (!reviewActionIsCurrent(context, beforeObservation)) return "retry"
  assertLeaseCurrent(context)
  const host = context.host ?? githubPrDeliveryHost()
  const observed = await observeStandalone(context, host, pullRequest.number)
  assertLeaseCurrent(context)
  // Observing an enabled or merged PR does not identify the submitting call.
  // Keep a live receipt across stale reads, but never recover it from PR state.
  if (ownsAutoMergeSubmission(context.repository, submissionFor(context))) return "submitted"
  if (!matchesStandaloneReview(context, beforeObservation, observed, pullRequest.number))
    return observed.state === "MERGED" ? "manual" : "retry"
  if (observed.review?.autoMergeEnabled === true) return "manual"
  if (observed.review?.autoMergeEnabled !== false) return "retry"
  return submitWithDeferredFallback(context, host, pullRequest.number, observed, beforeObservation)
}

async function submitWithDeferredFallback(
  context: AutoMergeContext,
  host: PrDeliveryHost,
  number: number,
  observed: StandaloneObservation,
  beforeObservation: ReturnType<typeof currentFacts>,
): Promise<"submitted" | "manual" | "retry"> {
  let immediateFacts = observed
  if (observed.review!.autoMergeAllowed === true) {
    const deferred = await submitStandaloneMerge(context, number, observed, true)
    if (deferred !== "declined") return deferred
    // Only a definitive refusal permits fall-through, and all merge gates
    // must be re-read before issuing the immediate command.
    immediateFacts = await observeStandalone(context, host, number)
    assertLeaseCurrent(context)
    if (
      !matchesStandaloneReview(context, beforeObservation, immediateFacts, number) ||
      immediateFacts.review?.autoMergeEnabled !== false
    )
      return "retry"
  }
  const immediate = await submitStandaloneMerge(context, number, immediateFacts, false)
  return immediate === "declined" ? "manual" : immediate
}

function matchesStandaloneReview(
  context: AutoMergeContext,
  beforeObservation: ReturnType<typeof currentFacts>,
  observed: Awaited<ReturnType<PrDeliveryHost["observePullRequest"]>>,
  pullRequestNumber: number,
) {
  return (
    isOpenStandalone(observed) &&
    observed.repository === context.target.repository &&
    observed.pullRequestNumber === pullRequestNumber &&
    observed.head === context.action.head &&
    observed.base === beforeObservation.watch!.base &&
    (observed.baseRevision ?? null) === beforeObservation.watch!.baseRevision &&
    observed.review?.head === context.action.head
  )
}

function isOpenStandalone(observed: StandaloneObservation): boolean {
  return (
    observed.authoritative === true &&
    observed.state === "OPEN" &&
    observed.draft === false &&
    observed.stackStatus === "standalone"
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
  deferred: boolean,
): Promise<StandaloneMergeGate> {
  if (!refreshMergeReadyAction(context, observed)) return { status: "retry" }
  assertLeaseCurrent(context)
  const { method, githubFenceAt } = await mergeMethod(context, true)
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
  const baseline = deferred ? deferredBaseline(observed, githubFenceAt) : undefined
  if (!recordAutoMergeAttempt(context.repository, submission, Date.now(), baseline))
    return { status: "manual" }
  return { status: "ready", submission, method }
}

function deferredBaseline(observed: StandaloneObservation, githubFenceAt: number | null) {
  const timeline = observed.review?.autoMergeTimeline
  if (!timeline || githubFenceAt === null) return
  const eventID = timeline.events.at(-1)?.id ?? (timeline.hasPreviousPage ? undefined : "")
  if (eventID !== undefined) return { githubFenceAt, eventID }
}

async function submitStandaloneMerge(
  context: AutoMergeContext,
  pullRequestNumber: number,
  observed: StandaloneObservation,
  deferred: boolean,
): Promise<"submitted" | "manual" | "retry" | "declined"> {
  const gate = await prepareStandaloneMerge(context, observed, deferred)
  if (gate.status !== "ready") return gate.status
  assertLeaseCurrent(context)
  const repository = context.target.repository!
  const result = await context.command(
    context.directory,
    "gh",
    [
      "pr",
      "merge",
      String(pullRequestNumber),
      ...(deferred ? ["--auto"] : []),
      "--match-head-commit",
      context.action.head,
      `--${gate.method}`,
      "--repo",
      repository,
    ],
    context.signal,
    // gh's status messages are suppressed unless it considers stdout a TTY.
    { GH_FORCE_TTY: "80", NO_COLOR: "1", CLICOLOR_FORCE: "0" },
  )
  // The lease gates submission, not the receipt: delivery may already have
  // cleared the action. A bare success (including an already-merged no-op)
  // or a lost reply cannot be promoted by any subsequent PR-state read.
  const receipt =
    result.code === 0
      ? mergeReceipt(result.stderr, repository, pullRequestNumber, gate.method, deferred)
      : null
  if (receipt)
    return acceptAutoMergeSubmission(context.repository, gate.submission, receipt)
      ? "submitted"
      : "retry"
  context.signal?.throwIfAborted()
  if (deferred && result.code === 1 && deferredRefusals.has(result.stderr.trim())) {
    context.repository.atomic((db) =>
      cancelAutoMergeSubmissionIn(
        db,
        context.repository.projectDirectory,
        gate.submission.targetID,
        gate.submission.head,
      ),
    )
    return "declined"
  }
  context.action.brief =
    "GitHub did not acknowledge the automatic merge. Inspect the PR before merging."
  return "manual"
}

// Explicit rejections of the enable mutation, not transport errors or
// rejections of an ordinary merge that gh can issue with --auto.
const deferredRefusals = new Set(
  [
    "Pull request is in clean status",
    "Pull request Pull request is in clean status",
    "Pull request Protected branch rules not configured for this branch",
    "Auto merge is not allowed for this repository",
  ].map((message) => `GraphQL: ${message} (enablePullRequestAutoMerge)`),
)

function mergeReceipt(
  stderr: string,
  repository: string,
  number: number,
  method: "merge" | "squash" | "rebase",
  deferred: boolean,
) {
  const pr = `${repositoryPath(repository).path}#${number}`
  const verb = { merge: "Merged", rebase: "Rebased and merged", squash: "Squashed and merged" }[
    method
  ]
  const via = { merge: "", rebase: " via rebase", squash: " via squash" }[method]
  // These messages are emitted by gh only after the corresponding mutation.
  // A deferred acknowledgement does not link any later merge to the request.
  const lines = stderr.trim().split(/\r?\n/)
  const status = lines.at(-1)
  if (status?.startsWith(`✓ ${verb} pull request ${pr} (`) && status.endsWith(")")) return "merge"
  if (
    deferred &&
    status ===
      `✓ Pull request ${pr} will be automatically merged${via} when all requirements are met`
  )
    return "deferred"
  return null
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

async function observeStandalone(
  context: AutoMergeContext,
  host: PrDeliveryHost,
  pullRequestNumber: number,
) {
  return host.observePullRequest(
    {
      directory: context.directory,
      remote: context.target.remote!,
      repository: context.target.repository!,
      pullRequestNumber,
      includeReview: true,
    },
    context.signal,
  )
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
  standalone = false,
) {
  const { host: githubHost, path } = repositoryPath(repository)
  const repoFacts = await command(
    directory,
    "gh",
    [
      "api",
      ...(standalone ? ["--include", "-H", "Cache-Control: no-cache"] : []),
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
  const { body, githubFenceAt } = githubCapabilityResponse(repoFacts.stdout)
  let methods: {
    allow_squash_merge?: boolean
    allow_merge_commit?: boolean
    allow_rebase_merge?: boolean
  }
  try {
    methods = JSON.parse(body) as typeof methods
  } catch {
    throw new Error("GitHub merge methods are unavailable")
  }
  const supported = {
    squash: methods.allow_squash_merge,
    merge: methods.allow_merge_commit,
    rebase: methods.allow_rebase_merge,
  }
  return {
    method: preferred
      ? supported[preferred]
        ? preferred
        : undefined
      : (["squash", "merge", "rebase"] as const).find((method) => supported[method]),
    githubFenceAt,
  }
}

function githubCapabilityResponse(stdout: string) {
  const boundary = stdout.startsWith("HTTP/") ? /\r?\n\r?\n/.exec(stdout) : null
  if (!boundary) return { body: stdout, githubFenceAt: null }
  const headers = stdout.slice(0, boundary.index)
  const body = stdout.slice(boundary.index + boundary[0].length)
  const date = /^date:[ \t]+([^\r\n]+)\r?$/im.exec(headers)?.[1]
  const githubTime = Date.parse(date ?? "")
  const githubFenceAt =
    Number.isFinite(githubTime) && new Date(githubTime).toUTCString() === date ? githubTime : null
  return { body, githubFenceAt }
}
