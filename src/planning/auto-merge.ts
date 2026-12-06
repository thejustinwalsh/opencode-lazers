import { repositoryReviewIn } from "../projects/settings.ts"
import type { TaskRepository } from "../storage.ts"
import { CodeReviewIntegrationTargetStore } from "../code-review/integrations/target-store.ts"
import { githubPrDeliveryHost } from "../runner/pr-delivery/host.ts"
import type { PrReviewAction, PrReviewActionLease } from "../runner/pr-delivery/review-watch.ts"
import { observeReviewWatchIn, readReviewWatchIn } from "../runner/pr-delivery/review-watch.ts"
import { PrDeliveryStore } from "../runner/pr-delivery/store.ts"
import { StackControls } from "./stack-tool.ts"
import { stackHostCommand } from "../runner/stack-watch/host.ts"
import type { PrDeliveryHost } from "../runner/pr-delivery/host.ts"
import type { StackHostCommand } from "../runner/stack-watch/host.ts"

export async function autoMergeReviewAction(input: {
  repository: TaskRepository
  controls: StackControls
  directory: string
  action: PrReviewAction
  lease?: PrReviewActionLease
  host?: PrDeliveryHost
  command?: StackHostCommand
}): Promise<"submitted" | "manual" | "retry"> {
  if (input.action.kind !== "mergeReady") return "manual"
  const signal = input.lease?.signal
  const assertCurrent = () => input.lease?.assertCurrent()
  assertCurrent()
  const targets = new CodeReviewIntegrationTargetStore(input.repository)
  const stored = targets.targetForTask(input.action.taskID)
  const target = stored?.target
  if (!target || target.mergePolicy !== "auto" || !target.repository || !target.remote)
    return "manual"
  if (target.id !== input.action.targetID || stored.observedHead !== input.action.head)
    return "retry"

  const currentFacts = () =>
    input.repository.read((db) => {
      const delivery = new PrDeliveryStore(input.repository).read(
        input.repository.projectDirectory,
        target.id,
      )
      const watch = readReviewWatchIn(db, input.repository.projectDirectory, target.id)
      return { delivery, watch }
    })
  const isNotReady = (current: ReturnType<typeof currentFacts>) =>
    !current.watch ||
    current.watch.actionID !== input.action.id ||
    current.watch.state !== "mergeReady" ||
    current.watch.head !== input.action.head ||
    !current.delivery ||
    current.delivery.currentHead !== input.action.head ||
    current.delivery.currentBaseBranch !== current.watch.base ||
    current.delivery.currentBaseRevision !== current.watch.baseRevision
  const current = currentFacts()
  if (isNotReady(current)) return "retry"

  const command = input.command ?? stackHostCommand
  const readMethod = () =>
    allowedMergeMethod(
      command,
      input.directory,
      target.repository!,
      input.repository.read(
        (db) => repositoryReviewIn(db, input.repository.projectDirectory).autoMergeMethod,
      ),
      signal,
    )
  const stackMethod = current.delivery?.state === "stacked" ? await readMethod() : undefined
  assertCurrent()
  if (current.delivery?.state === "stacked" && !stackMethod) return "manual"
  if (stackMethod) {
    assertCurrent()
    const stackResult = await input.controls.call(
      {
        action: "merge",
        taskID: input.action.taskID,
        mergeMethod: stackMethod,
        authorized: true,
        actionID: input.action.id,
      },
      {
        sessionID: "runtime-review-watch",
        reviewActionLease: input.lease,
      },
    )
    assertCurrent()
    if (stackResult.status === "merge-requested") return "submitted"
    if (stackResult.status !== "unavailable" || !stackResult.standalone) return "manual"
    return "retry"
  }
  if (current.delivery?.state !== "standalone") return "retry"

  const pullRequest = target.pullRequest
  if (!pullRequest?.number) return "manual"
  const beforeObservation = currentFacts()
  if (isNotReady(beforeObservation)) return "retry"
  assertCurrent()
  const host = input.host ?? githubPrDeliveryHost()
  const observed = await host.observePullRequest(
    {
      directory: input.directory,
      remote: target.remote,
      repository: target.repository,
      pullRequestNumber: pullRequest.number,
      includeReview: true,
    },
    signal,
  )
  assertCurrent()
  if (
    observed.state !== "OPEN" ||
    observed.draft !== false ||
    observed.stackStatus !== "standalone" ||
    observed.repository !== target.repository ||
    observed.pullRequestNumber !== pullRequest.number ||
    observed.head !== input.action.head ||
    observed.base !== beforeObservation.watch!.base ||
    (observed.baseRevision ?? null) !== beforeObservation.watch!.baseRevision ||
    !observed.review
  )
    return "retry"
  if (observed.review.head !== input.action.head) return "retry"
  if (observed.review.autoMergeEnabled === true) return "submitted"
  if (observed.review.autoMergeAllowed !== true) return "manual"
  const refreshed = input.repository.atomic((db) => {
    const delivery = new PrDeliveryStore(input.repository).read(
      input.repository.projectDirectory,
      target.id,
    )
    if (!delivery) return undefined
    observeReviewWatchIn(
      db,
      delivery,
      observed.review,
      target.reviewPolicy ?? undefined,
      Date.now(),
    )
    return readReviewWatchIn(db, input.repository.projectDirectory, target.id)
  })
  if (!refreshed || refreshed.actionID !== input.action.id || refreshed.state !== "mergeReady")
    return "retry"
  assertCurrent()
  const method = await readMethod()
  assertCurrent()
  if (!method) return "manual"
  if (targets.targetForTask(input.action.taskID)?.target.mergePolicy !== "auto") return "manual"
  if (isNotReady(currentFacts())) return "retry"
  assertCurrent()
  const result = await command(
    input.directory,
    "gh",
    [
      "pr",
      "merge",
      String(pullRequest.number),
      "--auto",
      "--match-head-commit",
      input.action.head,
      `--${method}`,
      "--repo",
      target.repository,
    ],
    signal,
  )
  assertCurrent()
  const after = await host.observePullRequest(
    {
      directory: input.directory,
      remote: target.remote,
      repository: target.repository,
      pullRequestNumber: pullRequest.number,
      includeReview: true,
    },
    signal,
  )
  assertCurrent()
  if (after.state === "MERGED" || after.review?.autoMergeEnabled === true) return "submitted"
  if (result.code !== 0) return "retry"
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
