import { githubRepositoryFromRemote } from "../../projects/github-remote.ts"
import type { StackHostCommand } from "../stack-watch/host.ts"

export type ReviewEnrollmentPolicy = {
  promoteDraft?: boolean
  reviewers?: readonly string[]
  reviewedReviewers?: readonly string[]
  previousReviewers?: readonly string[]
  workflowReviewers?: readonly string[]
  draftChecks?: readonly string[]
  mentionApps?: readonly string[]
}

export type ReviewEnrollmentInput = {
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
}

export type ReviewEnrollmentResult = {
  status: "unchanged" | "pending" | "updated"
  promoted: boolean
  requestedReviewers: string[]
  mentionedApps?: string[]
  missingChecks: string[]
  failedChecks: string[]
  pendingChecks: string[]
  reason?: string
}

export const reviewMentionMarker = "<!-- lazers-review-request -->"
export function reviewMentionBody(login: string, head: string) {
  return `@${login} Please review commit \`${head}\` and report your findings.\n\n${reviewMentionMarker}`
}

type PullRequestFacts = {
  number: number
  state: "open" | "closed"
  draft: boolean
  head: { sha: string }
  base: { ref: string; sha: string }
  requested_reviewers?: Array<{ login?: string }>
  requested_teams?: Array<{ slug?: string; name?: string }>
}

type Check = { name?: string; state?: string; bucket?: string }

function repositoryName(value: string): string {
  const parsed = githubRepositoryFromRemote(value) ?? githubRepositoryFromRemote(`https://${value}`)
  if (!parsed) throw new Error("The selected GitHub repository is invalid")
  return parsed
}

function repositoryPath(value: string): { host: string; path: string } {
  const canonical = repositoryName(value)
  const slash = canonical.indexOf("/")
  return { host: canonical.slice(0, slash), path: canonical.slice(slash + 1) }
}

async function readJSON(
  command: StackHostCommand,
  input: ReviewEnrollmentInput,
  args: string[],
  signal?: AbortSignal,
): Promise<unknown> {
  const result = await command(input.directory, "gh", args, signal)
  if (result.code !== 0) throw new Error(result.stderr || "GitHub review enrollment failed")
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw new Error("GitHub returned invalid review enrollment JSON")
  }
}

function checkName(check: Check): string | undefined {
  return typeof check.name === "string" && check.name.trim() ? check.name : undefined
}

function checkPassed(check: Check): boolean {
  return check.bucket === "pass" || check.state === "SUCCESS"
}

function checkPending(check: Check): boolean {
  return (
    check.bucket === "pending" ||
    ["PENDING", "QUEUED", "IN_PROGRESS", "REQUESTED", "WAITING"].includes(check.state ?? "")
  )
}

function reviewerKey(value: string): { kind: "user" | "team"; name: string } {
  const team = value.startsWith("team:")
  const name = team ? value.slice(5) : value.replace(/^@/, "")
  return { kind: team ? "team" : "user", name: name.toLowerCase() }
}

function activeReviewers(facts: PullRequestFacts) {
  return new Set([
    ...(facts.requested_reviewers ?? []).flatMap((reviewer) =>
      reviewer.login ? [`user:${reviewer.login.toLowerCase()}`] : [],
    ),
    ...(facts.requested_teams ?? []).flatMap((team) => {
      const name = team.slug ?? team.name
      return name ? [`team:${name.toLowerCase()}`] : []
    }),
  ])
}

function assertFacts(value: unknown, expected: ReviewEnrollmentInput): PullRequestFacts {
  if (!value || typeof value !== "object")
    throw new Error("GitHub returned invalid pull request facts")
  const facts = value as PullRequestFacts
  if (typeof facts.draft !== "boolean") throw new Error("GitHub returned invalid PR draft status")
  if (facts.number !== expected.pullRequestNumber || facts.state !== "open")
    throw new Error("The bound pull request is no longer open")
  if (facts.head?.sha !== expected.expectedHead)
    throw new Error("The bound pull request head changed before review enrollment")
  if (facts.base?.ref !== expected.expectedBaseBranch)
    throw new Error("The bound pull request base branch changed before review enrollment")
  if (facts.base?.sha !== expected.expectedBaseRevision)
    throw new Error("The bound pull request base revision changed before review enrollment")
  return facts
}

export async function enrollPullRequest(
  input: ReviewEnrollmentInput,
  command: StackHostCommand,
  signal?: AbortSignal,
): Promise<ReviewEnrollmentResult> {
  const { host, path } = repositoryPath(input.repository)
  const readFacts = async (): Promise<PullRequestFacts> =>
    assertFacts(
      await readJSON(
        command,
        input,
        [
          "api",
          "--hostname",
          host,
          `repos/${path}/pulls/${input.pullRequestNumber}`,
          "--jq",
          "{number,state,draft,head,base,requested_reviewers,requested_teams}",
        ],
        signal,
      ),
      input,
    )
  let facts = await readFacts()
  const configuredChecks = [...new Set(input.policy.draftChecks ?? [])]
  const missingChecks: string[] = []
  const failedChecks: string[] = []
  const pendingChecks: string[] = []
  if (facts.draft && configuredChecks.length) {
    const result = await command(
      input.directory,
      "gh",
      [
        "pr",
        "checks",
        String(input.pullRequestNumber),
        "--repo",
        repositoryName(input.repository),
        "--json",
        "name,state,bucket",
      ],
      signal,
    )
    if (result.code !== 0 && result.code !== 1 && result.code !== 8)
      throw new Error(result.stderr || "GitHub pull request checks failed")
    const noChecks =
      result.code === 1 &&
      !result.stdout.trim() &&
      /^no checks reported on the '.+' branch$/.test(result.stderr.trim())
    let checks: unknown
    try {
      checks = noChecks ? [] : JSON.parse(result.stdout)
    } catch {
      throw new Error(result.stderr.trim() || "GitHub returned invalid pull request checks")
    }
    if (!Array.isArray(checks)) throw new Error("GitHub returned invalid pull request checks")
    const rows: Check[] = checks.map((check) => (check && typeof check === "object" ? check : {}))
    for (const name of configuredChecks) {
      const named = rows.filter((check) => checkName(check) === name)
      if (!named.length) missingChecks.push(name)
      else if (named.some((check) => !checkPassed(check) && !checkPending(check)))
        failedChecks.push(name)
      else if (named.some(checkPending)) pendingChecks.push(name)
    }
  }
  const canPromote =
    facts.draft &&
    input.policy.promoteDraft === true &&
    missingChecks.length === 0 &&
    failedChecks.length === 0 &&
    pendingChecks.length === 0
  let promoted = false
  if (canPromote) {
    facts = await readFacts()
    if (!facts.draft) {
      promoted = true
    }
  }
  if (canPromote && facts.draft) {
    if (input.canPromoteDraft && !input.canPromoteDraft())
      return {
        status: "pending",
        promoted: false,
        requestedReviewers: [],
        missingChecks,
        failedChecks,
        pendingChecks,
        reason: "The current publication or task work no longer authorizes draft promotion",
      }
    try {
      const result = await command(
        input.directory,
        "gh",
        [
          "pr",
          "ready",
          String(input.pullRequestNumber),
          "--repo",
          repositoryName(input.repository),
        ],
        signal,
      )
      if (result.code !== 0)
        throw new Error(result.stderr || "GitHub could not promote the pull request")
    } catch (error) {
      signal?.throwIfAborted()
      if ((await readFacts()).draft) throw error
    }
    promoted = true
  }
  if (facts.draft) {
    return {
      status: promoted ? "updated" : "pending",
      promoted,
      requestedReviewers: [],
      missingChecks,
      failedChecks,
      pendingChecks,
      reason: "The pull request remains draft until its configured promotion policy is satisfied",
    }
  }
  facts = await readFacts()
  const backToDraft = (): ReviewEnrollmentResult => ({
    status: "pending",
    promoted: false,
    requestedReviewers: [],
    missingChecks,
    failedChecks,
    pendingChecks,
    reason: "The pull request became draft before reviewer enrollment",
  })
  if (facts.draft) return backToDraft()
  const active = activeReviewers(facts)
  for (const reviewer of input.policy.reviewedReviewers ?? []) {
    const parsed = reviewerKey(reviewer)
    if (parsed.name) active.add(`${parsed.kind}:${parsed.name}`)
  }
  const workflowReviewers = new Set(
    (input.policy.workflowReviewers ?? [])
      .map((reviewer) => reviewerKey(reviewer))
      .map((reviewer) => `${reviewer.kind}:${reviewer.name}`),
  )
  const previousReviewers = new Set(
    (input.policy.previousReviewers ?? [])
      .map(reviewerKey)
      .map((reviewer) => `${reviewer.kind}:${reviewer.name}`),
  )
  const requestedReviewers: string[] = []
  const initial = new Map<string, string>()
  const repeat = new Map<string, string>()
  const supportsRerequest = host === "github.com" || host.endsWith(".ghe.com")
  for (const configured of input.policy.reviewers ?? []) {
    const reviewer = reviewerKey(configured)
    const key = `${reviewer.kind}:${reviewer.name}`
    if (!reviewer.name || active.has(key) || workflowReviewers.has(key)) continue
    const group = supportsRerequest && previousReviewers.has(key) ? repeat : initial
    group.set(key, configured)
  }
  for (const [action, group] of [
    ["", initial],
    ["/rerequest", repeat],
  ] as const) {
    if (!group.size) continue
    facts = await readFacts()
    if (facts.draft) return backToDraft()
    const currentActive = activeReviewers(facts)
    const pending = [...group].filter(([key]) => !currentActive.has(key))
    if (!pending.length) continue
    try {
      const result = await command(
        input.directory,
        "gh",
        [
          "api",
          "--hostname",
          host,
          "--method",
          "POST",
          ...(action ? ["-H", "X-GitHub-Api-Version: 2026-03-10"] : []),
          `repos/${path}/pulls/${input.pullRequestNumber}/requested_reviewers${action}`,
          ...pending.flatMap(([key]) => {
            const team = key.startsWith("team:")
            return ["-f", team ? `team_reviewers[]=${key.slice(5)}` : `reviewers[]=${key.slice(5)}`]
          }),
        ],
        signal,
      )
      if (result.code !== 0) throw new Error(result.stderr || "GitHub could not request reviewers")
    } catch (error) {
      signal?.throwIfAborted()
      const observed = await readFacts()
      if (observed.draft) return backToDraft()
      const active = activeReviewers(observed)
      if (pending.some(([key]) => !active.has(key))) throw error
    }
    requestedReviewers.push(...pending.map(([, name]) => name))
  }
  const mentionedApps: string[] = []
  for (const login of input.policy.mentionApps ?? []) {
    if ((await readFacts()).draft) break
    signal?.throwIfAborted()
    if (input.canMentionApp && !input.canMentionApp(login)) continue
    const result = await command(
      input.directory,
      "gh",
      [
        "api",
        "--hostname",
        host,
        "--method",
        "POST",
        `repos/${path}/issues/${input.pullRequestNumber}/comments`,
        "-f",
        `body=${reviewMentionBody(login, input.expectedHead)}`,
      ],
      signal,
    )
    if (result.code !== 0)
      throw new Error(result.stderr || `GitHub could not request review from @${login}`)
    mentionedApps.push(login)
  }
  return {
    status: promoted || requestedReviewers.length || mentionedApps.length ? "updated" : "unchanged",
    ...(mentionedApps.length && { mentionedApps }),
    promoted,
    requestedReviewers,
    missingChecks,
    failedChecks,
    pendingChecks,
  }
}
