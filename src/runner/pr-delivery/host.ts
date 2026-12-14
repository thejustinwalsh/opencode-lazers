import { githubRepositoryFromRemote } from "../../projects/github-remote.ts"
import { ghApiRead } from "../stack-watch/gh-api-read.ts"
import {
  observePullRequest as observeRemotePullRequest,
  observeStack,
  stackHostCommand,
  type StackHostCommand,
} from "../stack-watch/host.ts"
import type {
  PrDeliveryContainment,
  PrDeliveryObservation,
  PrDeliveryStack,
  readMergeAuthorityIn,
} from "./store.ts"
import { observeGithubReview, type GithubReviewFacts } from "./github-review.ts"
import {
  enrollPullRequest as enrollGithubPullRequest,
  type ReviewEnrollmentPolicy,
  type ReviewEnrollmentResult,
} from "./review-enrollment.ts"

export type PrDeliveryHostInput = {
  directory: string
  remote: string
  repository: string
  pullRequestNumber: number
  mergeDestination?: Pick<
    NonNullable<ReturnType<typeof readMergeAuthorityIn>>,
    "repository" | "pullRequestNumber" | "branch" | "head" | "destinationBranch" | "mergeParent"
  >
  previousParent?: { number: number; branch: string }
  includeDraftReview?: boolean
  includeReview?: boolean
}

export type PrDeliveryHost = {
  retryTestJob?(
    input: PrDeliveryHostInput,
    head: string,
    job: import("./github-review.ts").ActionsJob,
    signal?: AbortSignal,
  ): Promise<void | "workflow-active">
  observePullRequest(
    input: PrDeliveryHostInput,
    signal?: AbortSignal,
  ): Promise<PrDeliveryObservation>
  enrollPullRequest?(
    input: {
      directory: string
      remote: string
      repository: string
      pullRequestNumber: number
      expectedHead: string
      expectedBaseBranch: string
      expectedBaseRevision: string
      canPromoteDraft?: () => boolean
      canMentionApp?: (login: string) => boolean
      policy: ReviewEnrollmentPolicy
      reviewedReviewers?: readonly string[]
    },
    signal?: AbortSignal,
  ): Promise<ReviewEnrollmentResult>
}

type RemoteRepository = { full_name?: unknown; default_branch?: unknown }
type RemoteCompare = { status?: unknown; ahead_by?: unknown; behind_by?: unknown }
type RemotePullRequest = Awaited<ReturnType<typeof observeRemotePullRequest>>

function mergeAuthorityFor(input: PrDeliveryHostInput, remote: RemotePullRequest) {
  const authority = input.mergeDestination
  if (remote.state !== "MERGED" || !authority) return
  if (
    authority.repository !== remote.repository ||
    authority.pullRequestNumber !== remote.number ||
    authority.branch !== remote.branch
  )
    throw new Error("The current pull request no longer matches its authorized merge destination")
  // Null distinguishes a known unreviewed head from the absence of an authority descriptor.
  if (authority.head !== remote.head) return null
  return authority
}

function assertStackMember(
  stack: ReturnType<typeof stackForObservation>,
  remote: RemotePullRequest,
) {
  if (!stack.stack) return
  const member = stack.stack.members.find((entry) => entry.number === remote.number)!
  if (
    member.branch !== remote.branch ||
    member.head !== remote.head ||
    member.base !== remote.base ||
    member.state !== remote.state ||
    member.draft !== remote.draft ||
    member.mergedAt !== remote.mergedAt ||
    (member.mergeCommit != null && member.mergeCommit !== remote.mergeCommit)
  )
    throw new Error("GitHub PR and stack observations disagree; re-read before delivery")
}

function openRetargetParent(
  input: PrDeliveryHostInput,
  defaultBranch: string,
  remote: RemotePullRequest,
  stack: ReturnType<typeof stackForObservation>,
) {
  const prior = input.previousParent
  if (
    !prior ||
    remote.state !== "OPEN" ||
    remote.base !== defaultBranch ||
    prior.branch === defaultBranch ||
    stack.stack?.members.some((member) => member.number === prior.number && member.mergeCommit)
  )
    return
  return prior
}

async function readLandedParent(
  command: StackHostCommand,
  input: PrDeliveryHostInput,
  defaultBranch: string,
  prior: NonNullable<PrDeliveryHostInput["previousParent"]> | undefined,
  signal?: AbortSignal,
): Promise<PrDeliveryObservation["landedParent"]> {
  if (!prior) return
  const parent = await observeRemotePullRequest(
    { ...input, pullRequest: prior.number },
    command,
    signal,
  )
  if (parent.branch !== prior.branch || parent.state !== "MERGED" || !parent.mergedAt) return
  const reached = await containmentFor(
    command,
    input,
    parent.repository,
    defaultBranch,
    parent.state,
    parent.base,
    parent.mergeCommit ?? null,
    undefined,
    signal,
  )
  if (parent.base === defaultBranch || (reached.status === "checked" && reached.contained))
    return {
      number: parent.number,
      branch: parent.branch,
      destination: defaultBranch,
      mergedAt: parent.mergedAt,
      ...(parent.mergeCommit && { mergeCommit: parent.mergeCommit }),
    }
}

function repositoryName(value: string): string {
  const parsed = githubRepositoryFromRemote(value) ?? githubRepositoryFromRemote(`https://${value}`)
  if (!parsed) throw new Error("The selected GitHub repository is invalid")
  return parsed
}

function repositoryPath(repository: string): { host: string; path: string } {
  const canonical = repositoryName(repository)
  const slash = canonical.indexOf("/")
  if (slash < 1 || slash === canonical.length - 1)
    throw new Error("The selected GitHub repository is invalid")
  return { host: canonical.slice(0, slash), path: canonical.slice(slash + 1) }
}

function stackForObservation(
  value: Awaited<ReturnType<typeof observeStack>>,
  repository: string,
  pullRequestNumber: number,
): { stack?: PrDeliveryStack; stackStatus: "stacked" | "standalone" | "gone" } {
  if (value.status === "unavailable") {
    if (value.reason === "No GitHub stack contains this pull request")
      return { stackStatus: "standalone" }
    throw new Error(value.reason)
  }
  const member = value.snapshot.members.find((entry) => entry.number === pullRequestNumber)
  if (!member) throw new Error("GitHub stack observation omitted the requested pull request")
  return {
    stackStatus: "stacked",
    stack: {
      number: value.snapshot.stackNumber,
      repository,
      trunk: value.snapshot.trunk,
      ...(value.snapshot.trunkHead ? { trunkHead: value.snapshot.trunkHead } : {}),
      members: value.snapshot.members.map((entry) => ({
        number: entry.number,
        branch: entry.branch,
        head: entry.head,
        base: entry.base,
        ...(entry.baseHead ? { baseRevision: entry.baseHead } : {}),
        state: entry.state,
        draft: entry.draft,
        mergedAt: entry.mergedAt,
        ...(entry.mergeCommit !== undefined ? { mergeCommit: entry.mergeCommit } : {}),
      })),
      authoritative: true,
    },
  }
}

function parseRepository(value: unknown, repository: string): string {
  if (!value || typeof value !== "object") throw new Error("GitHub returned an invalid repository")
  const row = value as RemoteRepository
  const slash = repository.indexOf("/")
  const expectedFullName = slash < 0 ? repository : repository.slice(slash + 1)
  if (typeof row.full_name !== "string" || row.full_name.toLowerCase() !== expectedFullName)
    throw new Error("GitHub returned a different repository")
  if (typeof row.default_branch !== "string" || !row.default_branch)
    throw new Error("GitHub returned no default branch")
  return row.default_branch
}

function parseCompare(
  value: unknown,
): Omit<
  Extract<PrDeliveryContainment, { status: "checked" }>,
  "status" | "mergeCommit" | "defaultBranch" | "contained"
> {
  if (!value || typeof value !== "object")
    throw new Error("GitHub returned an invalid compare result")
  const row = value as RemoteCompare
  if (
    row.status !== "ahead" &&
    row.status !== "behind" &&
    row.status !== "diverged" &&
    row.status !== "identical"
  )
    throw new Error("GitHub returned an invalid compare status")
  if (!Number.isSafeInteger(row.ahead_by) || !Number.isSafeInteger(row.behind_by))
    throw new Error("GitHub returned invalid compare counts")
  if ((row.ahead_by as number) < 0 || (row.behind_by as number) < 0)
    throw new Error("GitHub returned invalid compare counts")
  return {
    compareStatus: row.status,
    aheadBy: row.ahead_by as number,
    behindBy: row.behind_by as number,
  }
}

async function readJSON(
  command: StackHostCommand,
  input: PrDeliveryHostInput,
  args: string[],
  signal?: AbortSignal,
): Promise<unknown> {
  const result = await ghApiRead(command, input.directory, args, signal)
  if (result.code !== 0) throw new Error(result.stderr || "GitHub remote read failed")
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw new Error("GitHub returned invalid JSON")
  }
}

async function containmentFor(
  command: StackHostCommand,
  input: PrDeliveryHostInput,
  repository: string,
  defaultBranch: string,
  state: PrDeliveryObservation["state"],
  base: string,
  mergeCommit: string | null,
  selectedDestination?: string,
  signal?: AbortSignal,
): Promise<PrDeliveryContainment> {
  if (state !== "MERGED" || (!selectedDestination && base === defaultBranch))
    return { status: "not-required" }
  if (!mergeCommit) return { status: "not-checked", reason: "merged-pr-has-no-merge-commit" }
  const destinationBranch = selectedDestination ?? defaultBranch
  const { host, path } = repositoryPath(repository)
  const value = await readJSON(
    command,
    input,
    [
      "--hostname",
      host,
      `repos/${path}/compare/${mergeCommit}...${encodeURIComponent(destinationBranch)}`,
      "--jq",
      "{status,ahead_by,behind_by}",
    ],
    signal,
  )
  const compare = parseCompare(value)
  return {
    status: "checked",
    ...compare,
    contained:
      compare.behindBy === 0 &&
      (compare.compareStatus === "ahead" || compare.compareStatus === "identical"),
    mergeCommit,
    defaultBranch,
    destinationBranch,
  }
}

export function githubPrDeliveryHost(command: StackHostCommand = stackHostCommand): PrDeliveryHost {
  return {
    async retryTestJob(input, head, job, signal) {
      const { host, path } = repositoryPath(input.repository)
      const api = (endpoint: string) =>
        readJSON(command, input, ["--hostname", host, `repos/${path}/${endpoint}`], signal)
      const run = (await api(`actions/runs/${job.runID}`)) as {
        status: string
        head_sha: string
        run_attempt: number
        workflow_id?: number
        event?: string
        conclusion?: string | null
        head_repository?: { full_name: string }
      }
      if (
        run.head_sha !== head ||
        run.head_repository?.full_name?.toLowerCase() !== path.toLowerCase()
      )
        throw new Error(
          "The workflow head, repository or attempt is no longer eligible for an automatic retry.",
        )
      if (!run.status) throw new Error("GitHub did not return the workflow status.")
      if (run.status !== "completed") return "workflow-active"
      if (run.run_attempt !== 1)
        throw new Error(`Workflow ${job.runID} is already on attempt ${run.run_attempt}.`)
      const current = (await readJSON(
        command,
        input,
        [
          "--hostname",
          host,
          "--paginate",
          `repos/${path}/actions/runs/${job.runID}/attempts/1/jobs?per_page=100`,
          "--jq",
          `.jobs[] | select((.id | tostring) == ${JSON.stringify(job.jobID)}) | {id: (.id | tostring), name, status, conclusion}`,
        ],
        signal,
      )) as { id: string; name: string; status: string; conclusion: string | null }
      if (current.id !== job.jobID || current.name !== job.name)
        throw new Error(
          `GitHub did not list ${job.name} (job ${job.jobID}) in attempt 1 of workflow ${job.runID}.`,
        )
      if (current.status !== "completed" || current.conclusion === null) return "workflow-active"
      if (current.conclusion === "cancelled") {
        const annotations = (await api(`check-runs/${job.jobID}/annotations?per_page=100`)) as {
          message?: string
          annotation_level?: string
        }[]
        const exceededLimit = annotations.some(
          ({ message, annotation_level }) =>
            annotation_level === "failure" &&
            /^The job has exceeded the maximum execution time of \d+(?:h\d*)?m\d+s\.?$/.test(
              message?.trim() ?? "",
            ),
        )
        if (run.conclusion !== "cancelled" || !exceededLimit || !run.workflow_id || !run.event)
          throw new Error(`GitHub did not confirm a timeout for cancelled job ${job.name}.`)
        const latest = (await api(
          `actions/workflows/${run.workflow_id}/runs?head_sha=${head}&event=${encodeURIComponent(run.event)}&per_page=1`,
        )) as { workflow_runs: { id: number }[] }
        if (String(latest.workflow_runs[0]?.id) !== job.runID)
          throw new Error(`Workflow ${job.runID} is no longer the latest run on this head.`)
      } else if (!["failure", "timed_out"].includes(current.conclusion))
        throw new Error(`GitHub reports ${job.name} finished with ${current.conclusion}.`)
      const pr = (await api(`pulls/${input.pullRequestNumber}`)) as {
        state: string
        head: { sha: string; repo?: { full_name: string } }
      }
      if (
        pr.state !== "open" ||
        pr.head.sha !== head ||
        pr.head.repo?.full_name?.toLowerCase() !== path.toLowerCase()
      )
        throw new Error("The bound PR changed before retry.")
      const posted = await command(
        input.directory,
        "gh",
        [
          "api",
          "--hostname",
          host,
          "--method",
          "POST",
          `repos/${path}/actions/jobs/${job.jobID}/rerun`,
        ],
        signal,
      )
      if (posted.code !== 0) throw new Error(posted.stderr || "GitHub declined the test retry.")
    },
    async observePullRequest(input, signal) {
      const repository = repositoryName(input.repository)
      const remote = await observeRemotePullRequest(
        {
          directory: input.directory,
          remote: input.remote,
          repository,
          pullRequest: input.pullRequestNumber,
        },
        command,
        signal,
      )
      const { host, path } = repositoryPath(repository)
      const repositoryValue = await readJSON(
        command,
        input,
        ["--hostname", host, `repos/${path}`, "--jq", "{full_name,default_branch}"],
        signal,
      )
      const defaultBranch = parseRepository(repositoryValue, repository)
      const authority = mergeAuthorityFor(input, remote)
      const observedStack = await observeStack(
        {
          directory: input.directory,
          remote: input.remote,
          repository,
          pullRequest: input.pullRequestNumber,
        },
        command,
        signal,
      )
      const stack = stackForObservation(observedStack, repository, input.pullRequestNumber)
      assertStackMember(stack, remote)
      const containment: PrDeliveryContainment =
        authority === null
          ? { status: "not-checked", reason: "merged-pr-head-not-reviewed" }
          : await containmentFor(
              command,
              input,
              repository,
              defaultBranch,
              remote.state,
              remote.base,
              remote.mergeCommit ?? null,
              authority?.destinationBranch,
              signal,
            )
      const mergeParent = authority?.mergeParent
      const landedParent = await readLandedParent(
        command,
        input,
        defaultBranch,
        mergeParent?.branch === remote.base &&
          containment.status === "checked" &&
          containment.contained
          ? mergeParent
          : openRetargetParent(input, defaultBranch, remote, stack),
        signal,
      )
      let reviewProblem: string | undefined
      const review: GithubReviewFacts | undefined =
        input.includeReview &&
        remote.state === "OPEN" &&
        (!remote.draft || input.includeDraftReview)
          ? await observeGithubReview({
              command,
              directory: input.directory,
              host,
              owner: path.slice(0, path.indexOf("/")),
              name: path.slice(path.indexOf("/") + 1),
              pullRequestNumber: remote.number,
              head: remote.head,
              expectedBase: { ref: remote.base, ...(remote.baseHead && { sha: remote.baseHead }) },
              expectedState: remote.state,
              signal,
            }).catch((error: unknown) => {
              signal?.throwIfAborted()
              reviewProblem = error instanceof Error ? error.message : String(error)
              return undefined
            })
          : undefined
      return {
        ...(landedParent && { landedParent }),
        ...(reviewProblem && { reviewProblem }),
        repository,
        pullRequestNumber: remote.number,
        ...(remote.nodeID && { pullRequestID: remote.nodeID }),
        pullRequestURL: remote.url ?? `https://${repository}/pull/${remote.number}`,
        branch: remote.branch,
        head: remote.head,
        base: remote.base,
        baseRevision: remote.baseHead,
        state: remote.state,
        draft: remote.draft,
        mergedAt: remote.mergedAt,
        mergeCommit: remote.mergeCommit ?? null,
        defaultBranch,
        containment,
        ...stack,
        ...(review && { review }),
        authoritative: true,
      }
    },
    async enrollPullRequest(input, signal) {
      return enrollGithubPullRequest(
        {
          ...input,
          policy: {
            ...input.policy,
            ...(input.reviewedReviewers ? { reviewedReviewers: input.reviewedReviewers } : {}),
          },
        },
        command,
        signal,
      )
    },
  }
}
