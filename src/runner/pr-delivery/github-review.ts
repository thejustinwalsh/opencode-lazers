import { ghApiRead, type GhApiReadCommand } from "../stack-watch/gh-api-read.ts"

export type GithubReviewComment = {
  id: number
  author: string | null
  body: string
  createdAt: string
  updatedAt: string | null
  commit: string | null
  path: string | null
  line: number | null
  url: string | null
  authorType?: "User" | "Bot" | "Mannequin" | "Unknown"
}

export type GithubReviewThread = {
  id: string
  resolved: boolean
  outdated: boolean
  comments: GithubReviewComment[]
}

export type GithubReview = {
  id: number
  author: string | null
  state: string
  body: string
  submittedAt: string | null
  updatedAt: string | null
  commit: string | null
  authorType?: "User" | "Bot" | "Mannequin" | "Unknown"
}

export type ActionsJob = { runID: string; jobID: string; name: string }

export type GithubCheck = {
  actionsJob?: ActionsJob
  name: string
  status: string
  conclusion: string | null
  startedAt: string | null
  completedAt: string | null
  url: string | null
  source?: "check-run" | "status"
}

export type GithubReviewFacts = {
  head: string
  authorLogin: string | null
  viewerLogin?: string | null
  decision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN"
  mergeStateStatus: string | null
  autoMergeAllowed: boolean | null
  autoMergeEnabled: boolean | null
  autoMergeTimeline?: { hasPreviousPage: boolean; events: AutoMergeEvent[] }
  requestedUsers: string[]
  requestedTeams: string[]
  requestedBots: string[]
  reviews: GithubReview[]
  threads: GithubReviewThread[]
  comments: GithubReviewComment[]
  checks: GithubCheck[]
  complete: boolean
}

type AutoMergeEvent = { id: string; kind: "enabled" | "disabled"; createdAt: string }

// One saved anchor plus up to two complete enable/disable cycles.
const autoMergeTimelineLimit = 5
const autoMergeTimeline = `headRefOid state
  timelineItems(last:${autoMergeTimelineLimit},itemTypes:[
    AUTO_MERGE_ENABLED_EVENT, AUTO_SQUASH_ENABLED_EVENT, AUTO_REBASE_ENABLED_EVENT, AUTO_MERGE_DISABLED_EVENT
  ]){
    pageInfo{hasPreviousPage}
    nodes{
      __typename
      ... on AutoMergeEnabledEvent{id createdAt}
      ... on AutoSquashEnabledEvent{id createdAt}
      ... on AutoRebaseEnabledEvent{id createdAt}
      ... on AutoMergeDisabledEvent{id createdAt}
    }
  }`
const reviewQuery = `query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){pullRequest(number:$number){reviewDecision mergeable mergeStateStatus autoMergeRequest{enabledAt} viewerCanEnableAutoMerge ${autoMergeTimeline} author{login} reviewRequests(first:100){pageInfo{hasNextPage endCursor}nodes{requestedReviewer{__typename ... on User{login} ... on Bot{login} ... on Team{slug name}}}} comments(first:100){pageInfo{hasNextPage endCursor}nodes{databaseId body createdAt updatedAt url author{__typename login}}} reviews(first:100){pageInfo{hasNextPage endCursor}nodes{databaseId author{__typename login} state body submittedAt updatedAt commit{oid}}} reviewThreads(first:100){pageInfo{hasNextPage endCursor}nodes{id isResolved isOutdated comments(first:100){pageInfo{hasNextPage endCursor}nodes{databaseId body createdAt updatedAt url path line author{__typename login} commit{oid}}}}}}}}`

const pageQueries = {
  reviewRequests: `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewRequests(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{requestedReviewer{__typename ... on User{login} ... on Bot{login} ... on Team{slug name}}}}}}}`,
  comments: `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){comments(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{databaseId body createdAt updatedAt url author{__typename login}}}}}}`,
  reviews: `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviews(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{databaseId author{__typename login} state body submittedAt updatedAt commit{oid}}}}}}`,
  reviewThreads: `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{id isResolved isOutdated comments(first:100){pageInfo{hasNextPage endCursor}nodes{databaseId body createdAt updatedAt url path line author{__typename login} commit{oid}}}}}}}}`,
} as const

const threadPageQuery = `query($id:ID!,$after:String){node(id:$id){... on PullRequestReviewThread{comments(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{databaseId body createdAt updatedAt url path line author{__typename login} commit{oid}}}}}}`

async function json(
  command: GhApiReadCommand,
  directory: string,
  args: string[],
  signal?: AbortSignal,
) {
  const result = await ghApiRead(command, directory, args, signal)
  if (result.code !== 0) throw new Error(result.stderr || "GitHub review read failed")
  try {
    return JSON.parse(result.stdout) as unknown
  } catch {
    throw new Error("GitHub returned invalid review JSON")
  }
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`GitHub returned invalid ${label}`)
  return value as Record<string, unknown>
}

function text(value: unknown, label: string, nullable = false): string | null {
  if ((value === null || value === undefined) && nullable) return null
  if (typeof value !== "string") throw new Error(`GitHub returned invalid ${label}`)
  return value
}

function integer(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1)
    throw new Error(`GitHub returned invalid ${label}`)
  return value as number
}

function count(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw new Error(`GitHub returned invalid ${label}`)
  return value as number
}

function requiredText(value: unknown, label: string): string {
  const result = text(value, label)
  if (result === null) throw new Error(`GitHub returned invalid ${label}`)
  return result
}

function pageComplete(value: unknown, label: string): boolean {
  const page = object(value, `${label} page`)
  if (typeof page.hasNextPage !== "boolean")
    throw new Error(`GitHub review ${label} has invalid pagination`)
  if (page.hasNextPage && typeof page.endCursor !== "string")
    throw new Error(`GitHub review ${label} has no cursor`)
  return page.hasNextPage
}

function parseReview(value: unknown): GithubReview {
  const row = object(value, "review")
  const authorRow = row.author == null ? null : object(row.author, "review author")
  const author = authorRow === null ? null : text(authorRow.login, "review author login")
  return {
    id: integer(row.databaseId, "review ID"),
    author,
    state: requiredText(row.state, "review state"),
    body: requiredText(row.body, "review body"),
    submittedAt: text(row.submittedAt, "review submission time", true),
    updatedAt: text(row.updatedAt, "review update time", true),
    commit:
      row.commit === null
        ? null
        : text(object(row.commit, "review commit").oid, "review commit ID"),
    ...(authorRow && {
      authorType:
        typeof authorRow.__typename === "string"
          ? (authorRow.__typename as GithubReview["authorType"])
          : "Unknown",
    }),
  }
}

function parseComment(value: unknown): GithubReviewComment {
  const row = object(value, "review comment")
  const authorRow = row.author == null ? null : object(row.author, "comment author")
  const author = authorRow === null ? null : text(authorRow.login, "comment author login")
  return {
    id: integer(row.databaseId, "comment ID"),
    author,
    body: requiredText(row.body, "comment body"),
    createdAt: requiredText(row.createdAt, "comment creation time"),
    updatedAt: text(row.updatedAt, "comment update time", true),
    commit: !row.commit
      ? null
      : text(object(row.commit, "comment commit").oid, "comment commit ID"),
    path: text(row.path, "comment path", true),
    line: row.line === null || row.line === undefined ? null : integer(row.line, "comment line"),
    url: text(row.url, "comment URL", true),
    ...(authorRow && {
      authorType:
        typeof authorRow.__typename === "string"
          ? (authorRow.__typename as GithubReviewComment["authorType"])
          : "Unknown",
    }),
  }
}

type ReviewIdentity = { head: string; state: "OPEN" | "CLOSED" | "MERGED" }

function parseGraphQL(
  value: unknown,
  expected?: ReviewIdentity,
): Omit<GithubReviewFacts, "checks" | "head" | "complete"> {
  const root = object(value, "GraphQL response")
  const data = object(root.data, "GraphQL data")
  const repository = object(data.repository, "GraphQL repository")
  const pull = object(repository.pullRequest, "GraphQL pull request")
  if (expected) assertGraphQLIdentity(pull, expected)
  const users: string[] = []
  const teams: string[] = []
  const bots: string[] = []
  const author = pull.author == null ? null : object(pull.author, "pull request author")
  const requested = object(pull.reviewRequests, "review requests")
  pageComplete(requested.pageInfo, "requested reviewers")
  if (!Array.isArray(requested.nodes))
    throw new Error("GitHub returned invalid requested reviewers")
  for (const value of requested.nodes) {
    const row = object(value, "review request")
    if (row.requestedReviewer === null) continue
    const reviewer = object(row.requestedReviewer, "requested reviewer")
    if (reviewer.__typename === "Bot" && typeof reviewer.login === "string")
      bots.push(reviewer.login)
    else if (typeof reviewer.login === "string") users.push(reviewer.login)
    else if (typeof reviewer.slug === "string") teams.push(reviewer.slug)
    else throw new Error("GitHub returned an invalid requested reviewer")
  }
  const reviewsPage = object(pull.reviews, "reviews")
  pageComplete(reviewsPage.pageInfo, "reviews")
  if (!Array.isArray(reviewsPage.nodes)) throw new Error("GitHub returned invalid reviews")
  const threadsPage = object(pull.reviewThreads, "review threads")
  pageComplete(threadsPage.pageInfo, "review threads")
  if (!Array.isArray(threadsPage.nodes)) throw new Error("GitHub returned invalid review threads")
  const threads = threadsPage.nodes.map((value) => {
    const row = object(value, "review thread")
    const commentsPage = object(row.comments, "thread comments")
    pageComplete(commentsPage.pageInfo, "thread comments")
    if (!Array.isArray(commentsPage.nodes))
      throw new Error("GitHub returned invalid thread comments")
    return {
      id: requiredText(row.id, "thread ID"),
      resolved: row.isResolved === true,
      outdated: row.isOutdated === true,
      comments: commentsPage.nodes.map(parseComment),
    }
  })
  const decision = pull.reviewDecision
  if (
    decision !== null &&
    decision !== "APPROVED" &&
    decision !== "CHANGES_REQUESTED" &&
    decision !== "REVIEW_REQUIRED"
  )
    throw new Error("GitHub returned an invalid review decision")
  return {
    decision: decision as GithubReviewFacts["decision"],
    mergeable:
      pull.mergeable === "MERGEABLE" ||
      pull.mergeable === "CONFLICTING" ||
      pull.mergeable === "UNKNOWN"
        ? pull.mergeable
        : "UNKNOWN",
    mergeStateStatus: text(pull.mergeStateStatus, "merge state", true),
    ...parseAutoMergeFacts(pull),
    requestedUsers: users.sort(),
    requestedTeams: teams.sort(),
    requestedBots: bots.sort(),
    authorLogin: author && typeof author.login === "string" ? author.login : null,
    reviews: reviewsPage.nodes.map(parseReview),
    threads,
    comments: (() => {
      const page = object(pull.comments, "pull request comments")
      pageComplete(page.pageInfo, "pull request comments")
      if (!Array.isArray(page.nodes))
        throw new Error("GitHub returned invalid pull request comments")
      return page.nodes.map(parseComment)
    })(),
  }
}

function assertGraphQLIdentity(pull: Record<string, unknown>, expected: ReviewIdentity) {
  if (pull.headRefOid !== expected.head)
    throw new Error("GitHub pull request head changed during GraphQL review observation")
  if (pull.state !== expected.state)
    throw new Error("GitHub pull request state changed during GraphQL review observation")
}

function parseAutoMergeFacts(pull: Record<string, unknown>) {
  const request = pull.autoMergeRequest
  return {
    autoMergeAllowed:
      typeof pull.viewerCanEnableAutoMerge === "boolean" ? pull.viewerCanEnableAutoMerge : null,
    autoMergeEnabled:
      request === undefined
        ? null
        : request !== null && Boolean(object(request, "auto-merge request")),
    autoMergeTimeline:
      pull.state === "OPEN" ? parseAutoMergeTimeline(pull.timelineItems) : undefined,
  }
}

function parseAutoMergeTimeline(value: unknown): GithubReviewFacts["autoMergeTimeline"] {
  if (!value) return
  const { nodes, pageInfo } = object(value, "auto-merge timeline")
  const { hasPreviousPage } = object(pageInfo, "auto-merge timeline page")
  if (
    !Array.isArray(nodes) ||
    nodes.length > autoMergeTimelineLimit ||
    typeof hasPreviousPage !== "boolean"
  )
    return
  const events: AutoMergeEvent[] = []
  for (const node of nodes) {
    const event = parseAutoMergeEvent(node)
    if (!event) return
    events.push(event)
  }
  return { hasPreviousPage, events }
}

function parseAutoMergeEvent(node: unknown): AutoMergeEvent | undefined {
  const { __typename, id, createdAt } = object(node, "auto-merge event")
  if (typeof id !== "string" || !id || typeof createdAt !== "string") return
  if (
    __typename === "AutoMergeEnabledEvent" ||
    __typename === "AutoSquashEnabledEvent" ||
    __typename === "AutoRebaseEnabledEvent"
  )
    return { id, kind: "enabled", createdAt }
  if (__typename === "AutoMergeDisabledEvent") return { id, kind: "disabled", createdAt }
}

function parseChecks(value: unknown): GithubCheck[] {
  const root = object(value, "check runs")
  const total = count(root.total_count, "check run count")
  if (!Array.isArray(root.check_runs) || total < root.check_runs.length)
    throw new Error("GitHub check runs are truncated")
  return root.check_runs.map((value) => {
    const row = object(value, "check run")
    const name = requiredText(row.name, "check name")
    const match =
      row.app &&
      object(row.app, "check app").slug === "github-actions" &&
      typeof row.details_url === "string"
        ? /\/actions\/runs\/(\d+)\/job\/(\d+)(?:[/?#]|$)/.exec(row.details_url)
        : null
    return {
      ...(match && { actionsJob: { runID: match[1]!, jobID: match[2]!, name } }),
      name,
      status: requiredText(row.status, "check status").toUpperCase(),
      conclusion: text(row.conclusion, "check conclusion", true)?.toUpperCase() ?? null,
      startedAt: text(row.started_at, "check start time", true),
      completedAt: text(row.completed_at, "check completion time", true),
      url: text(row.html_url, "check URL", true),
      source: "check-run",
    }
  })
}

function connection(
  value: unknown,
  field: string,
): { nodes: unknown[]; hasNextPage: boolean; endCursor: string | null } {
  const root = object(value, "GraphQL response")
  const data = object(root.data, "GraphQL data")
  const repository = object(data.repository, "GraphQL repository")
  const pull = object(repository.pullRequest, "GraphQL pull request")
  const page = object(pull[field], field)
  if (!Array.isArray(page.nodes)) throw new Error(`GitHub returned invalid ${field}`)
  const next = pageComplete(page.pageInfo, field)
  return {
    nodes: page.nodes,
    hasNextPage: next,
    endCursor:
      next && typeof object(page.pageInfo, `${field} page`).endCursor === "string"
        ? (object(page.pageInfo, `${field} page`).endCursor as string)
        : null,
  }
}

async function paginateConnection(
  input: {
    command: GhApiReadCommand
    directory: string
    host: string
    owner: string
    name: string
    number: number
    signal?: AbortSignal
  },
  field: keyof typeof pageQueries,
  initial: unknown,
): Promise<unknown[]> {
  const first = connection(initial, field)
  const nodes = [...first.nodes]
  const seen = new Set<string>()
  let nextPage = first
  while (nextPage.hasNextPage) {
    const cursor = nextPage.endCursor
    if (!cursor || seen.has(cursor)) throw new Error("GitHub review pagination did not advance")
    seen.add(cursor)
    const page = await json(
      input.command,
      input.directory,
      [
        "--hostname",
        input.host,
        "graphql",
        "-f",
        `query=${pageQueries[field]}`,
        "-F",
        `owner=${input.owner}`,
        "-F",
        `name=${input.name}`,
        "-F",
        `number=${input.number}`,
        "-F",
        `after=${cursor}`,
      ],
      input.signal,
    )
    const next = connection(page, field)
    nodes.push(...next.nodes)
    nextPage = next
  }
  return nodes
}

async function paginateThreadComments(
  input: { command: GhApiReadCommand; directory: string; host: string; signal?: AbortSignal },
  thread: Record<string, unknown>,
): Promise<unknown[]> {
  const first = connection(
    { data: { repository: { pullRequest: { comments: thread.comments } } } },
    "comments",
  )
  const nodes = [...first.nodes]
  const seen = new Set<string>()
  let nextPage = first
  while (nextPage.hasNextPage) {
    const cursor = nextPage.endCursor
    if (!cursor || seen.has(cursor)) throw new Error("GitHub review pagination did not advance")
    seen.add(cursor)
    const page = await json(
      input.command,
      input.directory,
      [
        "--hostname",
        input.host,
        "graphql",
        "-f",
        `query=${threadPageQuery}`,
        "-F",
        `id=${requiredText(thread.id, "thread ID")}`,
        "-F",
        `after=${cursor}`,
      ],
      input.signal,
    )
    const root = object(page, "GraphQL response")
    const data = object(root.data, "GraphQL data")
    const node = object(data.node, "review thread")
    const next = connection(
      { data: { repository: { pullRequest: { comments: node.comments } } } },
      "comments",
    )
    nodes.push(...next.nodes)
    nextPage = next
  }
  return nodes
}

type ReviewLocation = {
  command: GhApiReadCommand
  directory: string
  host: string
  owner: string
  name: string
  pullRequestNumber: number
  signal?: AbortSignal
}

export async function readReviewConversation(input: ReviewLocation, expected?: ReviewIdentity) {
  const graph = await json(
    input.command,
    input.directory,
    [
      "--hostname",
      input.host,
      "graphql",
      "-f",
      `query=${reviewQuery}`,
      "-F",
      `owner=${input.owner}`,
      "-F",
      `name=${input.name}`,
      "-F",
      `number=${input.pullRequestNumber}`,
    ],
    input.signal,
  )
  const facts = parseGraphQL(graph, expected)
  const reviewInput = { ...input, number: input.pullRequestNumber }
  const requests = await paginateConnection(reviewInput, "reviewRequests", graph)
  facts.requestedUsers = []
  facts.requestedTeams = []
  facts.requestedBots = []
  for (const value of requests) {
    const row = object(value, "review request")
    if (row.requestedReviewer == null) continue
    const reviewer = object(row.requestedReviewer, "requested reviewer")
    if (reviewer.__typename === "Bot" && typeof reviewer.login === "string")
      facts.requestedBots.push(reviewer.login)
    else if (typeof reviewer.login === "string") facts.requestedUsers.push(reviewer.login)
    else if (typeof reviewer.slug === "string") facts.requestedTeams.push(reviewer.slug)
    else throw new Error("GitHub returned an invalid requested reviewer")
  }
  facts.requestedUsers.sort()
  facts.requestedTeams.sort()
  facts.requestedBots.sort()
  facts.reviews = (await paginateConnection(reviewInput, "reviews", graph)).map(parseReview)
  facts.comments = (await paginateConnection(reviewInput, "comments", graph)).map(parseComment)
  const threadNodes = await paginateConnection(reviewInput, "reviewThreads", graph)
  facts.threads = []
  for (const value of threadNodes) {
    const row = object(value, "review thread")
    const comments = await paginateThreadComments(input, row)
    facts.threads.push({
      id: requiredText(row.id, "thread ID"),
      resolved: row.isResolved === true,
      outdated: row.isOutdated === true,
      comments: comments.map(parseComment),
    })
  }
  const viewer = object(object(graph, "GraphQL response").data, "GraphQL data").viewer
  return {
    ...facts,
    viewerLogin: viewer ? text(object(viewer, "viewer").login, "viewer login") : null,
  }
}

export async function observeGithubReview(
  input: ReviewLocation & {
    head: string
    expectedBase?: { ref: string; sha?: string }
    expectedState?: "OPEN" | "CLOSED" | "MERGED"
  },
): Promise<GithubReviewFacts> {
  const { expectedState = "OPEN" } = input
  const facts = await readReviewConversation(input, {
    head: input.head,
    state: expectedState,
  })
  const checkRuns = await json(
    input.command,
    input.directory,
    [
      "--hostname",
      input.host,
      "--paginate",
      "--slurp",
      `repos/${input.owner}/${input.name}/commits/${input.head}/check-runs?per_page=100`,
    ],
    input.signal,
  )
  const checks = Array.isArray(checkRuns)
    ? checkRuns.flatMap((value) => {
        const row = object(value, "check run page")
        return parseChecks(row)
      })
    : parseChecks(checkRuns)
  const latestJobs = new Map<string, GithubCheck>()
  for (const check of checks) {
    const job = check.actionsJob
    if (!job) continue
    const key = JSON.stringify([job.runID, job.name])
    const previous = latestJobs.get(key)?.actionsJob
    if (!previous || BigInt(job.jobID) > BigInt(previous.jobID)) latestJobs.set(key, check)
  }
  const statuses = await json(
    input.command,
    input.directory,
    [
      "--hostname",
      input.host,
      "--paginate",
      "--slurp",
      `repos/${input.owner}/${input.name}/commits/${input.head}/status?per_page=100`,
    ],
    input.signal,
  )
  const statusPages = Array.isArray(statuses) ? statuses : [statuses]
  const legacyByContext = new Map<string, GithubCheck>()
  for (const value of statusPages) {
    const row = object(value, "status page")
    const contexts = row.statuses
    if (!Array.isArray(contexts)) throw new Error("GitHub returned invalid commit statuses")
    for (const context of contexts) {
      const item = object(context, "commit status")
      const state = requiredText(item.state, "status state").toUpperCase()
      const status: GithubCheck = {
        name: requiredText(item.context, "status context"),
        status: state === "PENDING" ? "PENDING" : "COMPLETED",
        conclusion: state === "PENDING" ? null : state,
        startedAt: null,
        completedAt: null,
        url: text(item.target_url, "status URL", true),
        source: "status" as const,
      }
      const current = legacyByContext.get(status.name)
      const updated = text(item.updated_at ?? item.created_at, "status update time", true)
      const currentUpdated = current?.completedAt
      if (!current || (updated && (!currentUpdated || updated > currentUpdated)))
        legacyByContext.set(status.name, { ...status, ...(updated && { completedAt: updated }) })
    }
  }
  const legacy = [...legacyByContext.values()]
  const remote = object(
    await json(
      input.command,
      input.directory,
      [
        "--hostname",
        input.host,
        `repos/${input.owner}/${input.name}/pulls/${input.pullRequestNumber}`,
      ],
      input.signal,
    ),
    "pull request",
  )
  const remoteHead = object(remote.head, "pull request head").sha
  if (remoteHead !== input.head)
    throw new Error("GitHub pull request head changed during review observation")
  if (input.expectedState && remote.state?.toString().toUpperCase() !== input.expectedState)
    throw new Error("GitHub pull request state changed during review observation")
  if (input.expectedBase) {
    const base = object(remote.base, "pull request base")
    if (
      base.ref !== input.expectedBase.ref ||
      (input.expectedBase.sha && base.sha !== input.expectedBase.sha)
    )
      throw new Error("GitHub pull request base changed during review observation")
  }
  return {
    ...facts,
    checks: [...checks.filter((c) => !c.actionsJob), ...latestJobs.values(), ...legacy],
    head: input.head,
    complete: true,
  }
}
