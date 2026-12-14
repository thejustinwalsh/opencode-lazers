import { sameObservedPullRequest } from "../../code-review/integrations/pr-identity.ts"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { z } from "zod"
import { isObjectID } from "../integration/git.ts"
import { githubRepositoryFromRemote } from "../../projects/github-remote.ts"

const exec = promisify(execFile)

export type HostCommandResult = { code: number; stdout: string; stderr: string }
export type HostCommand = (
  directory: string,
  executable: "git" | "gh",
  args: string[],
  signal?: AbortSignal,
) => Promise<HostCommandResult>

export type PublicationInput = {
  directory: string
  remote: string
  repository: string
  branch: string
  baseBranch: string
  reviewedCommit: string
  expectedRemoteHead?: string | null
  boundPullRequest?: { id: string; number: number; url: string }
  title: string
  body: string
}

export type PublishedPullRequest = {
  id: string
  number: number
  url: string
  title: string
  state: "OPEN" | "CLOSED" | "MERGED"
  isDraft: boolean
  baseRefName: string
  headRefName: string
  headRefOid: string
  mergeCommit?: { oid: string } | null
}

export type PublicationResult = {
  remoteHead: string
  pushAcknowledged: boolean
  pullRequest: PublishedPullRequest
}

const defaultCommand: HostCommand = async (directory, executable, args, signal) => {
  try {
    const result = await exec(executable, args, {
      cwd: directory,
      timeout: 60_000,
      maxBuffer: 512 * 1024,
      signal,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" },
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

function fail(message: string): never {
  throw new Error(message)
}

function requireOID(value: string, name: string): void {
  if (!isObjectID(value)) throw new Error(`${name} must be a full commit ID`)
}

function requireBranch(value: string, name: string): void {
  if (!value || value.startsWith("-")) throw new Error(`${name} is not a valid branch name`)
}

async function verifyBranch(
  command: HostCommand,
  input: PublicationInput,
  value: string,
  name: string,
) {
  const result = await command(input.directory, "git", ["check-ref-format", "--branch", value])
  if (result.code !== 0) throw new Error(`${name} is not a valid branch name`)
}

function recordedRepository(value: string): string {
  return githubRepositoryFromRemote(value) ?? githubRepositoryFromRemote(`https://${value}`) ?? ""
}

function lines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean)
}

async function publicationURL(command: HostCommand, input: PublicationInput): Promise<string> {
  const fetch = await command(input.directory, "git", ["remote", "get-url", "--", input.remote])
  if (fetch.code !== 0 || !fetch.stdout) fail("Cannot read the selected Git remote")
  const fetchURLs = lines(fetch.stdout)
  if (fetchURLs.length !== 1) fail("The selected Git remote must have one fetch URL")
  const push = await command(input.directory, "git", [
    "remote",
    "get-url",
    "--push",
    "--all",
    "--",
    input.remote,
  ])
  const pushURLs = push.code === 0 ? lines(push.stdout) : []
  if (pushURLs.length !== 1) fail("The selected Git remote must have one push URL")
  const fetchRepository = githubRepositoryFromRemote(fetchURLs[0]!)
  const pushRepository = githubRepositoryFromRemote(pushURLs[0]!)
  if (!fetchRepository || !pushRepository || fetchRepository !== pushRepository)
    throw new Error("The selected Git remote fetch and push repositories differ")
  if (fetchRepository !== input.repository.toLowerCase())
    throw new Error("The selected Git remote does not match the recorded repository")
  return pushURLs[0]!
}

async function remoteHead(
  command: HostCommand,
  directory: string,
  pushURL: string,
  branch: string,
): Promise<string | undefined> {
  const result = await command(directory, "git", [
    "ls-remote",
    "--heads",
    pushURL,
    `refs/heads/${branch}`,
  ])
  if (result.code !== 0) fail("Cannot inspect the remote branch")
  if (!result.stdout.trim()) return undefined
  const match = /^([0-9a-f]+)\s+refs\/heads\/([^\s]+)$/.exec(result.stdout.trim())
  if (match?.[2] !== branch || !isObjectID(match[1]))
    throw new Error("Git returned an unreadable remote branch")
  return match[1]
}

async function verifyCommit(command: HostCommand, input: PublicationInput) {
  const result = await command(input.directory, "git", [
    "cat-file",
    "-e",
    `${input.reviewedCommit}^{commit}`,
  ])
  if (result.code !== 0) fail("The reviewed commit is unavailable in the publication checkout")
}

async function commitTree(command: HostCommand, input: PublicationInput, revision: string) {
  const result = await command(input.directory, "git", [
    "rev-parse",
    "--verify",
    `${revision}^{tree}`,
  ])
  if (result.code !== 0 || !isObjectID(result.stdout.trim()))
    fail("The verified pull request tree is unavailable in the publication checkout")
  return result.stdout.trim()
}

export class PublicationBaseChanged extends Error {
  constructor(
    readonly baseBranch: string,
    readonly baseHead: string,
  ) {
    super(
      `Refresh the target base and re-review the combined candidate. Current ${baseBranch}: ${baseHead}`,
    )
  }
}

async function fetchObservedCommit(
  command: HostCommand,
  input: PublicationInput,
  url: string,
  branch: string,
  head: string,
) {
  const has = async () =>
    (await command(input.directory, "git", ["cat-file", "-e", `${head}^{commit}`])).code === 0
  if (await has()) return
  await command(input.directory, "git", [
    "fetch",
    "--no-tags",
    "--no-write-fetch-head",
    "--",
    url,
    `refs/heads/${branch}`,
  ])
  if (!(await has()))
    throw new Error(`The observed remote ${branch} commit is unavailable after fetch`)
}

async function isAncestor(
  command: HostCommand,
  input: PublicationInput,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  const result = await command(input.directory, "git", [
    "merge-base",
    "--is-ancestor",
    ancestor,
    descendant,
  ])
  if (result.code === 0) return true
  if (result.code === 1) return false
  fail(
    "Fetch the recorded remote and verify that the reviewed commit contains the current branch tip",
  )
}

async function isVerifiedRestack(
  command: HostCommand,
  input: PublicationInput,
  currentBase: string,
  expectedRemoteHead: string | undefined,
  existing: string | undefined,
  pullRequest: PublishedPullRequest | undefined,
): Promise<boolean> {
  if (
    !expectedRemoteHead ||
    existing !== expectedRemoteHead ||
    !input.boundPullRequest ||
    pullRequest?.headRefOid !== existing ||
    !existing ||
    !(await isAncestor(command, input, currentBase, existing))
  )
    return false
  return (
    (await commitTree(command, input, existing)) ===
    (await commitTree(command, input, input.reviewedCommit))
  )
}

async function assertExpectedRemoteHead(
  command: HostCommand,
  input: PublicationInput,
  expectedRemoteHead: string | undefined,
  existing: string | undefined,
  pullRequest: PublishedPullRequest | undefined,
): Promise<void> {
  if (!expectedRemoteHead || existing === expectedRemoteHead || existing === input.reviewedCommit)
    return
  if (
    !existing ||
    !input.boundPullRequest ||
    pullRequest?.headRefOid !== existing ||
    !(await isAncestor(command, input, expectedRemoteHead, existing))
  )
    throw new Error("The remote branch moved since its reviewed head")
}

async function verifiedCurrentBaseRestack(
  command: HostCommand,
  input: PublicationInput,
  baseBefore: string,
  expectedRemoteHead: string | undefined,
  existing: string | undefined,
  pullRequest: PublishedPullRequest | undefined,
): Promise<boolean> {
  if (await isAncestor(command, input, baseBefore, input.reviewedCommit)) return false
  if (
    await isVerifiedRestack(command, input, baseBefore, expectedRemoteHead, existing, pullRequest)
  )
    return true
  throw new PublicationBaseChanged(input.baseBranch, baseBefore)
}

async function assertExistingTipIsReviewedAncestor(
  command: HostCommand,
  input: PublicationInput,
  existing: string | undefined,
  verifiedRestack: boolean,
): Promise<void> {
  if (!existing || existing === input.reviewedCommit || verifiedRestack) return
  if (!(await isAncestor(command, input, existing, input.reviewedCommit)))
    throw new Error("The remote branch moved since its reviewed head")
}

async function verifyPublicationBranch(
  command: HostCommand,
  input: PublicationInput,
  baseBefore: string,
  expectedRemoteHead: string | undefined,
  existing: string | undefined,
  pullRequest: PublishedPullRequest | undefined,
): Promise<boolean> {
  await assertExpectedRemoteHead(command, input, expectedRemoteHead, existing, pullRequest)
  const verifiedRestack = await verifiedCurrentBaseRestack(
    command,
    input,
    baseBefore,
    expectedRemoteHead,
    existing,
    pullRequest,
  )
  await assertExistingTipIsReviewedAncestor(command, input, existing, verifiedRestack)
  return verifiedRestack
}

async function publishBranch(
  command: HostCommand,
  input: PublicationInput,
  pushURL: string,
  baseBefore: string,
  expectedRemoteHead: string | undefined,
  existing: string | undefined,
  pullRequest: PublishedPullRequest | undefined,
): Promise<{ remoteHead: string; pushAcknowledged: boolean }> {
  const alreadyRestacked = await verifyPublicationBranch(
    command,
    input,
    baseBefore,
    expectedRemoteHead,
    existing,
    pullRequest,
  )
  let pushAcknowledged = existing === input.reviewedCommit || alreadyRestacked
  if (!pushAcknowledged) {
    const ref = `refs/heads/${input.branch}`
    // A rollback can still fast-forward; update only the tip whose ancestry was checked.
    const lease = expectedRemoteHead && existing ? [`--force-with-lease=${ref}:${existing}`] : []
    const pushed = await command(input.directory, "git", [
      "push",
      "--no-follow-tags",
      "--recurse-submodules=no",
      ...lease,
      "--",
      pushURL,
      `${input.reviewedCommit}:${ref}`,
    ])
    const after = await remoteHead(command, input.directory, pushURL, input.branch)
    if (after !== input.reviewedCommit)
      fail("The remote branch does not contain the reviewed commit")
    pushAcknowledged = pushed.code === 0
  }
  const baseAfter = await remoteHead(command, input.directory, pushURL, input.baseBranch)
  if (!baseAfter)
    throw new Error(
      "The target base branch is unavailable; wait for the stacked parent or refresh the target",
    )
  const publishedHead = alreadyRestacked ? existing! : input.reviewedCommit
  if (baseAfter !== baseBefore)
    await fetchObservedCommit(command, input, pushURL, input.baseBranch, baseAfter)
  if (!(await isAncestor(command, input, baseAfter, publishedHead)))
    throw new PublicationBaseChanged(input.baseBranch, baseAfter)
  return { remoteHead: publishedHead, pushAcknowledged }
}

const pullSchema = z.object({
  id: z.string().min(1),
  number: z.int().positive(),
  url: z.url(),
  title: z.string(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  isDraft: z.boolean(),
  baseRefName: z.string(),
  headRefName: z.string(),
  headRefOid: z.string().refine(isObjectID),
  mergeCommit: z.object({ oid: z.string().refine(isObjectID) }).nullish(),
  headRepository: z.object({ nameWithOwner: z.string() }).nullish(),
  isCrossRepository: z.boolean().optional(),
})

function parsePullRequest(
  value: unknown,
  input: PublicationInput,
  options: { requireHead?: boolean; allowBaseMismatch?: boolean; allowMerged?: boolean } = {},
): PublishedPullRequest {
  const parsed = pullSchema.safeParse(value)
  if (!parsed.success) throw new Error("GitHub returned an invalid pull request identity")
  const { headRepository, isCrossRepository, ...pull } = parsed.data
  const expectedURL = `https://${input.repository}/pull/${pull.number}`
  if (
    pull.url.toLowerCase() !== expectedURL ||
    isCrossRepository !== false ||
    headRepository?.nameWithOwner.toLowerCase() !== input.repository.split("/").slice(1).join("/")
  )
    throw new Error("GitHub pull request is not from the recorded repository")
  if (
    (!options.allowBaseMismatch && pull.baseRefName !== input.baseBranch) ||
    pull.headRefName !== input.branch
  )
    throw new Error("GitHub pull request branches differ from the recorded target")
  if (pull.state !== "OPEN" && !(options.allowMerged && pull.state === "MERGED"))
    throw new Error("A closed or merged GitHub pull request must be dispositioned")
  if (options.requireHead !== false && pull.headRefOid !== input.reviewedCommit)
    throw new Error("GitHub pull request head differs from the reviewed commit")
  return pull
}

const pullFields =
  "id,number,url,title,state,isDraft,baseRefName,headRefName,headRefOid,headRepository,isCrossRepository,mergeCommit"

async function inspectPullRequest(
  command: HostCommand,
  input: PublicationInput,
  urlOrNumber: string,
  options: { requireHead?: boolean; allowMerged?: boolean } = {},
) {
  const result = await command(input.directory, "gh", [
    "pr",
    "view",
    urlOrNumber,
    "--repo",
    input.repository,
    "--json",
    pullFields,
  ])
  if (result.code !== 0) fail("Cannot inspect the GitHub pull request")
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    fail("GitHub returned invalid pull request JSON")
  }
  return parsePullRequest(parsed, input, options)
}

async function findPullRequest(
  command: HostCommand,
  input: PublicationInput,
  existingHead?: string,
) {
  const result = await command(input.directory, "gh", [
    "pr",
    "list",
    "--repo",
    input.repository,
    "--head",
    input.branch,
    "--state",
    "all",
    "--limit",
    "20",
    "--json",
    pullFields,
  ])
  if (result.code !== 0) fail("Cannot find the GitHub pull request")
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    fail("GitHub returned invalid pull request JSON")
  }
  if (!Array.isArray(parsed)) throw new Error("GitHub returned an invalid pull request list")
  const candidates = parsed.map((item) =>
    parsePullRequest(item, input, {
      requireHead: false,
      allowBaseMismatch: true,
      allowMerged: true,
    }),
  )
  const wrongBase = candidates.find((item) => item.baseRefName !== input.baseBranch)
  if (wrongBase)
    throw new Error("A GitHub pull request exists for this branch with a different base")
  const matching = candidates.filter(
    (item) =>
      item.state === "MERGED" ||
      item.headRefOid === input.reviewedCommit ||
      item.headRefOid === existingHead,
  )
  if (matching.length > 1) throw new Error("Multiple GitHub pull requests match the target")
  if (matching[0]) return matching[0]
  if (parsed.length)
    throw new Error("A GitHub pull request exists for this target with a different head")
  return undefined
}

export async function publishReviewedCommit(
  input: PublicationInput,
  command: HostCommand = defaultCommand,
  signal?: AbortSignal,
  assertNotCancelled?: () => void,
): Promise<PublicationResult> {
  const providedCommand = command
  const run: HostCommand = (directory, executable, args) => {
    if (signal?.aborted) throw new Error("Publication aborted")
    if (
      (executable === "git" && args[0] === "push") ||
      (executable === "gh" && args[0] === "pr" && args[1] === "create")
    )
      assertNotCancelled?.()
    return providedCommand(directory, executable, args, signal)
  }
  command = run
  requireOID(input.reviewedCommit, "reviewedCommit")
  if (input.expectedRemoteHead) requireOID(input.expectedRemoteHead, "expectedRemoteHead")
  requireBranch(input.branch, "branch")
  requireBranch(input.baseBranch, "baseBranch")
  if (input.branch === input.baseBranch)
    throw new Error("A pull request head must differ from its base")
  if (!input.repository || input.repository.includes("\n"))
    throw new Error("repository is required")
  const canonicalRepository = recordedRepository(input.repository)
  if (!canonicalRepository) throw new Error("repository must be a GitHub repository")
  input = { ...input, repository: canonicalRepository }
  await verifyBranch(command, input, input.branch, "branch")
  await verifyBranch(command, input, input.baseBranch, "baseBranch")
  const pushURL = await publicationURL(command, input)
  await verifyCommit(command, input)
  const baseBefore = await remoteHead(command, input.directory, pushURL, input.baseBranch)
  if (!baseBefore)
    throw new Error(
      "The target base branch is unavailable; wait for the stacked parent or refresh the target",
    )
  await fetchObservedCommit(command, input, pushURL, input.baseBranch, baseBefore)
  const existing = await remoteHead(command, input.directory, pushURL, input.branch)
  const pullRequest = input.boundPullRequest
    ? await inspectPullRequest(command, input, input.boundPullRequest.url, {
        requireHead: false,
        allowMerged: true,
      })
    : await findPullRequest(command, input, existing)
  if (input.boundPullRequest) {
    if (!pullRequest) throw new Error("The bound GitHub pull request was not found")
    if (!sameObservedPullRequest(input.boundPullRequest, pullRequest, input.repository))
      throw new Error("The bound GitHub pull request identity does not match")
  }
  if (pullRequest?.state === "MERGED") {
    const merged = pullRequest.mergeCommit?.oid
    if (
      !merged ||
      !(await isAncestor(command, input, merged, baseBefore)) ||
      !(await isAncestor(command, input, input.reviewedCommit, pullRequest.headRefOid)) ||
      !(await isAncestor(command, input, input.reviewedCommit, merged))
    )
      throw new Error("A closed or merged GitHub pull request must be dispositioned")
    return {
      remoteHead: pullRequest.headRefOid,
      pushAcknowledged: false,
      pullRequest,
    }
  }
  const { remoteHead: publishedHead, pushAcknowledged } = await publishBranch(
    command,
    input,
    pushURL,
    baseBefore,
    input.expectedRemoteHead ?? undefined,
    existing,
    pullRequest,
  )
  if (pullRequest) {
    const inspected = await inspectPullRequest(command, input, pullRequest.url, {
      requireHead: false,
    })
    if (!sameObservedPullRequest(pullRequest, inspected, input.repository))
      throw new Error("The GitHub pull request identity changed during publication")
    if (inspected.headRefOid !== publishedHead)
      throw new Error("GitHub pull request head changed during publication")
    return { remoteHead: publishedHead, pushAcknowledged, pullRequest: inspected }
  }
  const created = await command(input.directory, "gh", [
    "pr",
    "create",
    "--repo",
    input.repository,
    "--head",
    input.branch,
    "--base",
    input.baseBranch,
    "--draft",
    "--title",
    input.title,
    "--body",
    input.body,
  ])
  const url = created.stdout
    .trim()
    .split(/\s+/)
    .find((token) => /^https:\/\//.test(token))
  if (created.code !== 0 && !url) {
    const recovered = await findPullRequest(command, input)
    if (recovered)
      return {
        remoteHead: input.reviewedCommit,
        pushAcknowledged,
        pullRequest: await inspectPullRequest(command, input, recovered.url),
      }
    fail("Cannot create the GitHub pull request")
  }
  if (!url) fail("GitHub did not return a pull request URL")
  return {
    remoteHead: input.reviewedCommit,
    pushAcknowledged,
    pullRequest: await inspectPullRequest(command, input, url),
  }
}
