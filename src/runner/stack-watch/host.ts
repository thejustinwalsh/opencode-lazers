import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { z } from "zod"
import { githubRepositoryFromRemote } from "../../projects/github-remote.ts"

export type StackHostCommandResult = { code: number; stdout: string; stderr: string }
export type StackHostCommand = (
  directory: string,
  executable: "git" | "gh",
  args: string[],
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
) => Promise<StackHostCommandResult>

export type StackMember = {
  number: number
  url?: string
  state: "OPEN" | "MERGED" | "CLOSED"
  draft: boolean
  branch: string
  base: string
  baseHead?: string
  head: string
  mergedAt: string | null
  mergeCommit?: string | null
}

export type StackSnapshot = {
  repository: string
  stackNumber: number
  trunk: string
  trunkHead?: string
  members: StackMember[]
}

export type StackExpectation = {
  stackNumber?: number
  trunk?: string
  trunkHead?: string
  members?: Array<{
    number: number
    branch?: string
    head?: string
    base?: string
    baseHead?: string
  }>
}

export type StackObservation =
  | { status: "observed"; snapshot: StackSnapshot }
  | { status: "unavailable"; stage: string; reason: string }

export type StackWatchInput = {
  directory: string
  remote: string
  repository: string
  stackNumber?: number
  pullRequest?: number
  expected?: StackExpectation
}

export type StackAppendInput = StackWatchInput & {
  stackNumber: number
  pullRequests: number[]
  expectedMembers: Array<number | { number: number; branch?: string; head?: string }>
}

export type StackLinkInput = StackWatchInput & {
  parentPullRequest: number
  childPullRequest: number
}

export type StackMergeInput = StackWatchInput & {
  beforeSubmit?: (members: readonly StackMember[]) => void
  onSubmitted?: () => void
  signal?: AbortSignal
  stackNumber: number
  expectedTrunk?: string
  targetPullRequest?: number
  mergeMethod: "merge" | "squash" | "rebase"
  expectedMembers: Array<
    number | { number: number; branch?: string; head?: string; base?: string; baseHead?: string }
  >
}

export type PullRequestSnapshot = {
  repository: string
  nodeID?: string
  number: number
  url: string
  state: "OPEN" | "MERGED" | "CLOSED"
  draft: boolean
  branch: string
  base: string
  baseHead?: string
  head: string
  mergedAt: string | null
  mergeCommit?: string | null
}

const exec = promisify(execFile)
const objectID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/
const positive = z.number().int().positive()

const remoteMember = z.object({
  number: positive,
  state: z.enum(["open", "closed"]),
  draft: z.boolean(),
  merged_at: z.iso.datetime().nullable(),
  merge_commit_sha: z.string().regex(objectID).nullable().optional(),
  html_url: z.url().optional(),
  base: z.object({
    ref: z.string().min(1),
    sha: z.string().regex(objectID).optional(),
    repo: z.object({ url: z.url() }),
  }),
  head: z.object({
    ref: z.string().min(1),
    sha: z.string().regex(objectID),
    repo: z.object({ url: z.url() }),
  }),
})
const remoteStack = z.object({
  number: positive,
  base: z.object({ ref: z.string().min(1), sha: z.string().regex(objectID).optional() }),
  pull_requests: z.array(remoteMember),
})
const remoteStackReference = z.object({
  number: positive,
  pull_requests: z.array(z.object({ number: positive })),
})
const remotePullRequest = z.object({
  number: positive,
  node_id: z.string().min(1).optional(),
  html_url: z.url().optional(),
  state: z.enum(["open", "closed"]),
  draft: z.boolean(),
  merged_at: z.iso.datetime().nullable(),
  merge_commit_sha: z.string().regex(objectID).nullable().optional(),
  base: z.object({
    ref: z.string().min(1),
    sha: z.string().regex(objectID).optional(),
    repo: z.object({ url: z.url() }),
  }),
  head: z.object({
    ref: z.string().min(1),
    sha: z.string().regex(objectID),
    repo: z.object({ url: z.url() }),
  }),
})

const defaultCommand: StackHostCommand = async (directory, executable, args, signal, extraEnv) => {
  try {
    const result = await exec(executable, args, {
      cwd: directory,
      timeout: 30_000,
      maxBuffer: executable === "gh" && args[0] === "api" ? Infinity : 512 * 1024,
      signal,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0", ...extraEnv },
    })
    return { code: 0, stdout: result.stdout.trim(), stderr: result.stderr.trim() }
  } catch (error) {
    const failure = error as {
      code?: number | string
      stdout?: string
      stderr?: string
      message?: string
    }
    if (signal?.aborted) throw error
    return {
      code: typeof failure.code === "number" ? failure.code : 127,
      stdout: failure.stdout?.trim() ?? "",
      stderr: failure.stderr?.trim() || failure.message?.trim() || "command failed",
    }
  }
}

export const stackHostCommand: StackHostCommand = defaultCommand

function boundDefaultCommand(repository: string): StackHostCommand {
  return (directory, executable, args, signal) =>
    defaultCommand(directory, executable, args, signal, { GH_REPO: repositoryName(repository) })
}

function fail(message: string): never {
  throw new Error(message)
}

function repositoryName(value: string): string {
  const parsed = githubRepositoryFromRemote(value) ?? githubRepositoryFromRemote(`https://${value}`)
  if (!parsed) fail("The selected GitHub repository is invalid")
  return parsed
}

function githubRepositoryPath(value: string): { host: string; path: string } {
  const repository = repositoryName(value)
  const slash = repository.indexOf("/")
  if (slash < 1 || slash === repository.length - 1)
    fail("The selected GitHub repository is invalid")
  return { host: repository.slice(0, slash), path: repository.slice(slash + 1) }
}

function repositoryFromApiURL(value: string): { host: string; path: string } | undefined {
  const parsed = URL.parse(value)
  if (!parsed) return
  const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/")
  const index = parts.indexOf("repos")
  if (index < 0 || index + 2 >= parts.length) return
  return {
    host: parsed.host.toLowerCase(),
    path: `${parts[index + 1]}/${parts[index + 2]}`,
  }
}

function assertRepositoryURL(value: string, repository: string, kind: string): void {
  const expected = githubRepositoryPath(repository)
  const actual = repositoryFromApiURL(value)
  const hostMatches =
    actual && (actual.host === expected.host || actual.host === `api.${expected.host}`)
  if (!actual || !hostMatches || actual.path !== expected.path)
    fail(`GitHub returned a ${kind} from a different repository`)
}

async function verifyRemote(
  input: StackWatchInput,
  command: StackHostCommand,
  signal?: AbortSignal,
): Promise<string> {
  const fetch = await command(
    input.directory,
    "git",
    ["remote", "get-url", "--", input.remote],
    signal,
  )
  if (fetch.code !== 0 || !fetch.stdout) fail("Cannot read the selected Git remote")
  const parsed = githubRepositoryFromRemote(fetch.stdout)
  if (!parsed || parsed !== repositoryName(input.repository))
    fail("The selected Git remote does not match the recorded GitHub repository")
  return parsed
}

async function readRemoteStack(
  input: StackWatchInput,
  repository: string,
  command: StackHostCommand,
  signal?: AbortSignal,
): Promise<unknown> {
  if (input.stackNumber === undefined && input.pullRequest === undefined)
    fail("A stack number or pull request is required to observe a stack")
  let number = input.stackNumber
  if (number === undefined) {
    const { host, path } = githubRepositoryPath(repository)
    const result = await command(
      input.directory,
      "gh",
      [
        "api",
        "--hostname",
        host,
        `repos/${path}/stacks`,
        "--method",
        "GET",
        "-f",
        `pull_request=${input.pullRequest}`,
      ],
      signal,
    )
    if (result.code !== 0) fail("Cannot locate the GitHub stack containing the pull request")
    let values: unknown
    try {
      values = JSON.parse(result.stdout)
    } catch {
      fail("GitHub returned invalid stack JSON")
    }
    const stacks = z.array(remoteStackReference).safeParse(values)
    if (!stacks.success) fail("GitHub returned invalid stack JSON")
    if (stacks.data.length === 0) fail("No GitHub stack contains this pull request")
    if (stacks.data.length !== 1) fail("The pull request belongs to multiple GitHub stacks")
    if (!stacks.data[0]!.pull_requests.some((member) => member.number === input.pullRequest))
      fail("GitHub stack discovery did not contain the requested pull request")
    number = stacks.data[0]!.number
  }
  const { host, path } = githubRepositoryPath(repository)
  const result = await command(
    input.directory,
    "gh",
    ["api", "--hostname", host, `repos/${path}/stacks/${number}`],
    signal,
  )
  if (result.code !== 0) {
    if (/\b404\b|not found/i.test(result.stderr)) fail("GitHub stack was not found (404)")
    fail("Cannot inspect the GitHub stack: remote read failed")
  }
  try {
    return JSON.parse(result.stdout)
  } catch {
    fail("GitHub returned invalid stack JSON")
  }
}

async function assertNoStackNumberCollision(
  input: StackWatchInput,
  repository: string,
  number: number,
  command: StackHostCommand,
  signal?: AbortSignal,
): Promise<void> {
  const { host, path } = githubRepositoryPath(repository)
  const result = await command(
    input.directory,
    "gh",
    ["api", "--hostname", host, `repos/${path}/stacks/${number}`],
    signal,
  )
  signal?.throwIfAborted()
  if (result.code === 0) fail(`Pull request #${number} is also stack #${number}`)
  if (!/\bHTTP 404\b/i.test(result.stderr))
    fail("Cannot disambiguate the numeric parent from an existing GitHub stack")
}

function parseSnapshot(
  value: unknown,
  repository: string,
  expected?: StackExpectation,
): StackSnapshot {
  const parsed = remoteStack.safeParse(value)
  if (!parsed.success) fail("GitHub returned an incomplete stack snapshot")
  const members = parsed.data.pull_requests.map((member) => {
    const mergedAt = member.merged_at ?? null
    const state: StackMember["state"] = mergedAt
      ? "MERGED"
      : (member.state.toUpperCase() as StackMember["state"])
    if (state !== "OPEN" && state !== "MERGED" && state !== "CLOSED")
      fail("GitHub returned an unknown stack pull request state")
    const url = `https://${repository}/pull/${member.number}`
    assertRepositoryURL(member.base.repo.url, repository, "base")
    assertRepositoryURL(member.head.repo.url, repository, "head")
    if (member.html_url && member.html_url.toLowerCase() !== url.toLowerCase())
      fail("GitHub returned a pull request from a different repository")
    return {
      number: member.number,
      url,
      state,
      draft: member.draft,
      branch: member.head.ref,
      base: member.base.ref,
      ...(member.base.sha ? { baseHead: member.base.sha } : {}),
      head: member.head.sha,
      mergedAt,
      ...(member.merge_commit_sha !== undefined ? { mergeCommit: member.merge_commit_sha } : {}),
    }
  })
  if (new Set(members.map((member) => member.number)).size !== members.length)
    fail("GitHub returned duplicate pull requests in the stack")
  const snapshot = {
    repository,
    stackNumber: parsed.data.number,
    trunk: parsed.data.base.ref,
    ...(parsed.data.base.sha ? { trunkHead: parsed.data.base.sha } : {}),
    members,
  }
  if (expected?.stackNumber !== undefined && snapshot.stackNumber !== expected.stackNumber)
    fail("GitHub stack number differs from the recorded target")
  if (expected?.trunk !== undefined && snapshot.trunk !== expected.trunk)
    fail("GitHub stack trunk differs from the recorded target")
  if (expected?.trunkHead !== undefined && snapshot.trunkHead !== expected.trunkHead)
    fail("GitHub stack trunk commit differs from the recorded target")
  if (expected?.members) {
    if (expected.members.length !== members.length)
      fail("GitHub stack membership differs from the recorded target")
    expected.members.forEach((recorded, index) => {
      const actual = members[index]
      if (
        !actual ||
        actual.number !== recorded.number ||
        (recorded.branch && actual.branch !== recorded.branch) ||
        (recorded.head && actual.head !== recorded.head) ||
        (recorded.base && actual.base !== recorded.base) ||
        (recorded.baseHead && actual.baseHead !== recorded.baseHead)
      )
        fail("GitHub stack changed: member identity differs from the recorded target")
    })
  }
  return snapshot
}

export async function observeStack(
  input: StackWatchInput,
  commandOrSignal?: StackHostCommand | AbortSignal,
  signal?: AbortSignal,
): Promise<StackObservation> {
  const repository = repositoryName(input.repository)
  const command =
    typeof commandOrSignal === "function" ? commandOrSignal : boundDefaultCommand(repository)
  const requestSignal = typeof commandOrSignal === "function" ? signal : commandOrSignal
  let stage = "remote"
  try {
    const selectedRepository = await verifyRemote(input, command, requestSignal)
    stage = "stack"
    const value = await readRemoteStack(input, selectedRepository, command, requestSignal)
    return {
      status: "observed",
      snapshot: parseSnapshot(value, selectedRepository, input.expected),
    }
  } catch (error) {
    return {
      status: "unavailable",
      stage,
      reason: error instanceof Error ? error.message.slice(0, 600) : String(error),
    }
  }
}

export async function observePullRequest(
  input: StackWatchInput & { pullRequest: number },
  commandOrSignal?: StackHostCommand | AbortSignal,
  signal?: AbortSignal,
): Promise<PullRequestSnapshot> {
  const repository = repositoryName(input.repository)
  const command =
    typeof commandOrSignal === "function" ? commandOrSignal : boundDefaultCommand(repository)
  const requestSignal = typeof commandOrSignal === "function" ? signal : commandOrSignal
  await verifyRemote(input, command, requestSignal)
  const { host, path } = githubRepositoryPath(repository)
  const result = await command(
    input.directory,
    "gh",
    ["api", "--hostname", host, `repos/${path}/pulls/${input.pullRequest}`],
    requestSignal,
  )
  if (result.code !== 0) {
    if (/\b404\b|not found/i.test(result.stderr))
      fail(`GitHub pull request #${input.pullRequest} was not found (404)`)
    fail("Cannot inspect the GitHub pull request")
  }
  let payload: unknown
  try {
    payload = JSON.parse(result.stdout)
  } catch {
    fail("GitHub returned invalid pull request JSON")
  }
  const parsed = remotePullRequest.safeParse(payload)
  if (!parsed.success) fail("GitHub returned an incomplete pull request snapshot")
  assertRepositoryURL(parsed.data.base.repo.url, repository, "base")
  assertRepositoryURL(parsed.data.head.repo.url, repository, "head")
  if (parsed.data.number !== input.pullRequest)
    fail("GitHub returned a different pull request than the requested target")
  return {
    repository,
    number: parsed.data.number,
    ...(parsed.data.node_id && { nodeID: parsed.data.node_id }),
    url: parsed.data.html_url ?? `https://${repository}/pull/${parsed.data.number}`,
    state: parsed.data.merged_at
      ? "MERGED"
      : (parsed.data.state.toUpperCase() as PullRequestSnapshot["state"]),
    draft: parsed.data.draft,
    branch: parsed.data.head.ref,
    base: parsed.data.base.ref,
    ...(parsed.data.base.sha ? { baseHead: parsed.data.base.sha } : {}),
    head: parsed.data.head.sha,
    mergedAt: parsed.data.merged_at,
    mergeCommit: parsed.data.merge_commit_sha ?? null,
  }
}

function assertStackTarget(
  snapshot: StackSnapshot,
  expectedMembers: Array<
    number | { number: number; branch?: string; head?: string; base?: string; baseHead?: string }
  >,
): void {
  if (
    snapshot.members.length !== expectedMembers.length ||
    snapshot.members.some((member, index) => {
      const expected = expectedMembers[index]
      if (expected === undefined) return true
      if (typeof expected === "number") return member.number !== expected
      return (
        member.number !== expected.number ||
        (expected.branch !== undefined && member.branch !== expected.branch) ||
        (expected.head !== undefined && member.head !== expected.head) ||
        (expected.base !== undefined && member.base !== expected.base) ||
        (expected.baseHead !== undefined && member.baseHead !== expected.baseHead)
      )
    })
  )
    fail("GitHub stack changed; re-inspect before mutating it")
}

export async function appendStack(
  input: StackAppendInput,
  command?: StackHostCommand,
): Promise<StackSnapshot> {
  const run = command ?? boundDefaultCommand(input.repository)
  const expected = { ...input.expected, stackNumber: input.stackNumber }
  const before = await observeStack({ ...input, expected }, run)
  if (before.status !== "observed") fail(before.reason)
  assertStackTarget(before.snapshot, input.expectedMembers)
  if (!input.pullRequests.length) fail("At least one pull request is required to append to a stack")
  const unique = new Set(input.pullRequests)
  if (
    unique.size !== input.pullRequests.length ||
    input.pullRequests.some((number) =>
      before.snapshot.members.some((member) => member.number === number),
    )
  )
    fail("The appended pull request list contains an existing or duplicate member")
  const result = await run(input.directory, "gh", [
    "stack",
    "link",
    String(input.stackNumber),
    ...input.pullRequests.map(String),
    "--remote",
    input.remote,
  ])
  if (result.code !== 0) fail(result.stderr || "gh stack link failed")
  const after = await observeStack({ ...input, expected: { stackNumber: input.stackNumber } }, run)
  if (after.status !== "observed") fail(after.reason)
  const expectedMembers = [...input.expectedMembers, ...input.pullRequests]
  assertStackTarget(after.snapshot, expectedMembers)
  return after.snapshot
}

/** Link the first dependent PR pair, then read the authoritative stack identity. */
export async function linkStack(
  input: StackLinkInput,
  command?: StackHostCommand,
): Promise<StackSnapshot> {
  const run = command ?? boundDefaultCommand(input.repository)
  if (input.parentPullRequest === input.childPullRequest)
    fail("A stack parent and child must be different pull requests")
  const repository = repositoryName(input.repository)
  const result = await run(input.directory, "gh", [
    "stack",
    "link",
    `https://${repository}/pull/${input.parentPullRequest}`,
    `https://${repository}/pull/${input.childPullRequest}`,
    "--remote",
    input.remote,
  ])
  if (result.code !== 0) fail(result.stderr || "gh stack link failed")
  const observed = await observeStack(
    { ...input, pullRequest: input.childPullRequest, stackNumber: undefined },
    run,
  )
  if (observed.status !== "observed") fail(observed.reason)
  return observed.snapshot
}

async function mergePreflight(
  input: StackMergeInput,
  run: StackHostCommand,
  expected: StackExpectation,
): Promise<StackSnapshot> {
  input.signal?.throwIfAborted()
  const before = await observeStack(
    { ...input, expected: { ...expected, members: undefined } },
    run,
    input.signal,
  )
  input.signal?.throwIfAborted()
  if (before.status !== "observed") fail(before.reason)
  return before.snapshot
}

async function assertMergeTargetIsUnambiguous(
  input: StackMergeInput,
  snapshot: StackSnapshot,
  target: StackMember,
  run: StackHostCommand,
) {
  await assertNoStackNumberCollision(input, snapshot.repository, target.number, run, input.signal)
  input.signal?.throwIfAborted()
}

async function submitStackMerge(
  input: StackMergeInput,
  run: StackHostCommand,
  targetArg: string,
): Promise<StackHostCommandResult> {
  input.signal?.throwIfAborted()
  const result = await run(
    input.directory,
    "gh",
    ["stack", "merge", targetArg, "--yes", `--${input.mergeMethod}`],
    input.signal,
  )
  return result
}

async function observeSubmittedStackMerge(
  input: StackMergeInput,
  run: StackHostCommand,
): Promise<StackSnapshot | undefined> {
  const after = await observeStack(
    { ...input, expected: { stackNumber: input.stackNumber } },
    run,
    input.signal,
  )
  input.signal?.throwIfAborted()
  if (after.status === "unavailable") {
    if (input.onSubmitted) return undefined
    fail("Merge was submitted but GitHub confirmation failed; do not retry automatically")
  }
  return after.snapshot
}

export async function mergeStack(
  input: StackMergeInput,
  command?: StackHostCommand,
): Promise<StackSnapshot | undefined> {
  const run = command ?? boundDefaultCommand(input.repository)
  const expected = { ...input.expected, stackNumber: input.stackNumber }
  const before = await mergePreflight(input, run, expected)
  if (input.expectedTrunk !== undefined && before.trunk !== input.expectedTrunk)
    fail(
      `The stack destination changed from ${input.expectedTrunk} to ${before.trunk}; select the destination again before merging`,
    )
  const target = input.targetPullRequest
  const targetIndex =
    target === undefined
      ? before.members.length - 1
      : before.members.findIndex((member) => member.number === target)
  if (targetIndex < 0) fail("The requested merge pull request is not in the recorded stack")
  const recordedTargetIndex =
    target === undefined
      ? input.expectedMembers.length - 1
      : input.expectedMembers.findIndex((member) =>
          typeof member === "number" ? member === target : member.number === target,
        )
  if (
    recordedTargetIndex < 0 ||
    (target === undefined && recordedTargetIndex !== input.expectedMembers.length - 1)
  )
    fail("The recorded merge prefix does not end at the requested pull request")
  if (targetIndex !== recordedTargetIndex)
    fail("The remote merge prefix changed; re-inspect before mutating it")
  const selectedExpected = input.expectedMembers.slice(0, recordedTargetIndex + 1)
  if (
    selectedExpected.some((member) => typeof member === "number" || !member.branch || !member.head)
  )
    fail("Each selected merge member requires its recorded branch and head")
  assertStackTarget(
    { ...before, members: before.members.slice(0, targetIndex + 1) },
    selectedExpected,
  )
  const targetMember = before.members[targetIndex]!
  if (
    targetMember.state !== "OPEN" ||
    before.members
      .slice(0, targetIndex + 1)
      .some((member) => member.state !== "MERGED" && (member.state !== "OPEN" || member.draft))
  )
    fail("The requested merge prefix contains a draft or closed unmerged pull request")
  let previousOpenBranch: string | undefined
  for (const member of before.members.slice(0, targetIndex + 1)) {
    if (member.state === "MERGED") continue
    const expectedBase = previousOpenBranch ?? before.trunk
    if (member.base !== expectedBase)
      fail("The requested merge span contains a pull request retargeted outside the stack")
    previousOpenBranch = member.branch
  }
  await assertMergeTargetIsUnambiguous(input, before, targetMember, run)
  const targetArg = String(targetMember.number)
  input.beforeSubmit?.(before.members.slice(0, targetIndex + 1))
  const result = await submitStackMerge(input, run, targetArg)
  if (result.code !== 0) fail(result.stderr || "gh stack merge failed")
  input.onSubmitted?.()
  return observeSubmittedStackMerge(input, run)
}
