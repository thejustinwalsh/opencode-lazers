import { expect, test } from "bun:test"
import { observeGithubReview } from "./github-review.ts"
import type { StackHostCommand } from "../stack-watch/host.ts"

const oid = "a".repeat(40)

function commandFor(graph: unknown, checks: unknown): StackHostCommand {
  return async (_directory, _executable, args) => ({
    code: 0,
    stderr: "",
    stdout: args.includes("graphql")
      ? JSON.stringify(graph)
      : args.some((arg) => arg.includes("/pulls/"))
        ? JSON.stringify({ head: { sha: oid } })
        : args.some((arg) => arg.includes("/status?"))
          ? JSON.stringify([
              {
                total_count: 1,
                statuses: [
                  { context: "security", state: "pending", created_at: "2026-01-01T00:00:00Z" },
                ],
              },
            ])
          : JSON.stringify([checks]),
  })
}

test("collects current-head reviews, requested reviewers, threads, conversation comments, and named checks", async () => {
  const command = commandFor(
    {
      data: {
        repository: {
          pullRequest: {
            reviewDecision: "APPROVED",
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            viewerCanEnableAutoMerge: true,
            autoMergeRequest: null,
            headRefOid: oid,
            state: "OPEN",
            timelineItems: {
              pageInfo: { hasPreviousPage: false },
              nodes: [
                {
                  __typename: "AutoMergeDisabledEvent",
                  id: "disabled",
                  createdAt: "2026-01-01T00:00:00Z",
                },
              ],
            },
            reviewRequests: {
              pageInfo: { hasNextPage: false },
              nodes: [
                { requestedReviewer: { login: "alice" } },
                { requestedReviewer: { slug: "platform" } },
              ],
            },
            comments: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  databaseId: 11,
                  body: "looks good",
                  createdAt: "2026-01-01T00:00:00Z",
                  updatedAt: null,
                  url: "https://example.test/comment/11",
                  author: { __typename: "User", login: "carol" },
                },
              ],
            },
            reviews: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  databaseId: 7,
                  author: { __typename: "User", login: "alice" },
                  state: "APPROVED",
                  body: "ship",
                  submittedAt: "2026-01-01T00:00:00Z",
                  updatedAt: "2026-01-01T00:00:00Z",
                  commit: { oid },
                },
              ],
            },
            reviewThreads: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  id: "PRRT_1",
                  isResolved: false,
                  isOutdated: false,
                  comments: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        databaseId: 9,
                        body: "please rename",
                        createdAt: "2026-01-01T00:00:00Z",
                        updatedAt: null,
                        url: "https://example.test/comment/9",
                        path: "src/a.ts",
                        line: 4,
                        author: { __typename: "Bot", login: "pullfrog" },
                        commit: { oid },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    },
    {
      total_count: 2,
      check_runs: [
        {
          name: "pullfrog",
          status: "completed",
          conclusion: "failure",
          app: { slug: "github-actions" },
          details_url: "https://github.com/acme/project/actions/runs/12/job/30",
        },
        {
          name: "pullfrog",
          app: { slug: "github-actions" },
          details_url: "https://github.com/acme/project/actions/runs/12/job/31",
          status: "completed",
          conclusion: "success",
          started_at: "2026-01-01T00:00:00Z",
          completed_at: "2026-01-01T00:01:00Z",
          html_url: "https://example.test/check",
        },
      ],
    },
  )
  const input = {
    command,
    directory: "/tmp/project",
    host: "github.com",
    owner: "acme",
    name: "project",
    pullRequestNumber: 4,
    head: oid,
  }
  const facts = await observeGithubReview(input)
  expect(facts).toMatchObject({
    head: oid,
    decision: "APPROVED",
    mergeable: "MERGEABLE",
    autoMergeAllowed: true,
    autoMergeEnabled: false,
    autoMergeTimeline: {
      hasPreviousPage: false,
      events: [{ kind: "disabled", id: "disabled", createdAt: "2026-01-01T00:00:00Z" }],
    },
    requestedUsers: ["alice"],
    requestedTeams: ["platform"],
  })
  expect(facts.checks).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: "pullfrog", conclusion: "SUCCESS" })]),
  )
  expect(facts.checks.filter((c) => c.name === "pullfrog").map((c) => c.actionsJob)).toEqual([
    { name: "pullfrog", runID: "12", jobID: "31" },
  ])
  expect(facts.threads[0]).toMatchObject({
    resolved: false,
    comments: [{ id: 9, path: "src/a.ts", authorType: "Bot" }],
  })
  expect(facts.comments[0]).toMatchObject({ id: 11, author: "carol", path: null })
  expect(facts.checks).toContainEqual(
    expect.objectContaining({
      name: "security",
      status: "PENDING",
      conclusion: null,
      source: "status",
    }),
  )
  // The final REST read cannot validate merge facts from a different GraphQL head.
  const staleGraph: StackHostCommand = async (directory, executable, args, signal) => {
    const result = await command(directory, executable, args, signal)
    return args.includes("graphql")
      ? { ...result, stdout: result.stdout.replace(oid, "b".repeat(40)) }
      : result
  }
  await expect(observeGithubReview({ ...input, command: staleGraph })).rejects.toThrow(
    "GitHub pull request head changed during GraphQL review observation",
  )
  const unverifiedTimeline: StackHostCommand = async (directory, executable, args, signal) => {
    const result = await command(directory, executable, args, signal)
    if (!args.includes("graphql")) return result
    return {
      ...result,
      stdout: result.stdout.replace("AutoMergeDisabledEvent", "HeadRefForcePushedEvent"),
    }
  }
  expect(
    (await observeGithubReview({ ...input, command: unverifiedTimeline })).autoMergeTimeline,
  ).toBeUndefined()
})

test.each([
  ["AUTO_SQUASH_ENABLED_EVENT", "AutoSquashEnabledEvent"],
  ["AUTO_REBASE_ENABLED_EVENT", "AutoRebaseEnabledEvent"],
])("requests and parses %s as bounded enable evidence", async (itemType, __typename) => {
  const createdAt = "2026-01-01T00:00:01Z"
  const enabled = { __typename, id: "enabled", createdAt }
  const observe = (nodes: unknown[]) => {
    const empty = { pageInfo: { hasNextPage: false }, nodes: [] }
    const command = commandFor(
      {
        data: {
          repository: {
            pullRequest: {
              headRefOid: oid,
              state: "OPEN",
              reviewDecision: null,
              autoMergeRequest: null,
              timelineItems: { pageInfo: { hasPreviousPage: false }, nodes },
              reviewRequests: empty,
              comments: empty,
              reviews: empty,
              reviewThreads: empty,
            },
          },
        },
      },
      { total_count: 0, check_runs: [] },
    )
    return observeGithubReview({
      command: async (directory, executable, args) => {
        if (args.includes("graphql")) {
          const query = args.find((arg) => arg.startsWith("query="))
          const selection = query?.match(/timelineItems\(last:5,\s*itemTypes:\[([^\]]+)\]\)/)
          expect(selection?.[1]?.split(",").map((type) => type.trim())).toContain(itemType)
          expect(query).toContain(`... on ${__typename}{id createdAt}`)
        }
        return command(directory, executable, args)
      },
      directory: "/tmp/project",
      host: "github.com",
      owner: "acme",
      name: "project",
      pullRequestNumber: 4,
      head: oid,
    })
  }
  expect((await observe([enabled])).autoMergeTimeline).toEqual({
    hasPreviousPage: false,
    events: [{ kind: "enabled", id: "enabled", createdAt }],
  })
  expect((await observe([{ ...enabled, id: "" }])).autoMergeTimeline).toBeUndefined()
  expect((await observe([{ ...enabled, createdAt: null }])).autoMergeTimeline).toBeUndefined()
  const oversized = Array.from({ length: 6 }, (_, i) => ({ ...enabled, id: `event-${i}` }))
  expect((await observe(oversized)).autoMergeTimeline).toBeUndefined()
})

test("fails closed when GitHub repeats a review page cursor", async () => {
  const command = commandFor(
    {
      data: {
        repository: {
          pullRequest: {
            reviewDecision: null,
            mergeable: "UNKNOWN",
            mergeStateStatus: "UNKNOWN",
            viewerCanEnableAutoMerge: false,
            autoMergeRequest: null,
            headRefOid: oid,
            state: "OPEN",
            author: null,
            reviewRequests: { pageInfo: { hasNextPage: true, endCursor: "cursor" }, nodes: [] },
            comments: { pageInfo: { hasNextPage: false }, nodes: [] },
            reviews: { pageInfo: { hasNextPage: false }, nodes: [] },
            reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
          },
        },
      },
    },
    { total_count: 0, check_runs: [] },
  )
  await expect(
    observeGithubReview({
      command,
      directory: "/tmp/project",
      host: "github.com",
      owner: "acme",
      name: "project",
      pullRequestNumber: 4,
      head: oid,
    }),
  ).rejects.toThrow("pagination did not advance")
})

test("paginates comments and preserves amended review facts before the final head check", async () => {
  const comments = Array.from({ length: 100 }, (_, index) => ({
    databaseId: index + 1,
    body: "comment",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: null,
    url: null,
    author: null,
  }))
  const graph = {
    data: {
      repository: {
        pullRequest: {
          reviewDecision: null,
          mergeable: "UNKNOWN",
          mergeStateStatus: "CLEAN",
          viewerCanEnableAutoMerge: false,
          autoMergeRequest: null,
          headRefOid: oid,
          state: "OPEN",
          author: { login: "owner" },
          reviewRequests: { pageInfo: { hasNextPage: false }, nodes: [] },
          comments: { pageInfo: { hasNextPage: true, endCursor: "comments-1" }, nodes: comments },
          reviews: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                databaseId: 2,
                author: { __typename: "User", login: "alice" },
                state: "COMMENTED",
                body: "edited",
                submittedAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-02T00:00:00Z",
                commit: { oid },
              },
            ],
          },
          reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
        },
      },
    },
  }
  const command: StackHostCommand = async (_directory, _executable, args) => {
    if (args.includes("graphql")) {
      const cursor = args.find((arg) => arg.startsWith("after=comments-"))
      if (cursor) {
        const page = Number(cursor.slice("after=comments-".length))
        return {
          code: 0,
          stderr: "",
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  comments: {
                    pageInfo: { hasNextPage: page < 12, endCursor: "comments-" + (page + 1) },
                    nodes: [
                      {
                        databaseId: 100 + page,
                        body: "new",
                        createdAt: "2026-01-02T00:00:00Z",
                        updatedAt: null,
                        url: null,
                        author: null,
                      },
                    ],
                  },
                },
              },
            },
          }),
        }
      }
      return { code: 0, stderr: "", stdout: JSON.stringify(graph) }
    }
    if (args.some((arg) => arg.includes("/pulls/")))
      return { code: 0, stderr: "", stdout: JSON.stringify({ head: { sha: oid } }) }
    if (args.some((arg) => arg.includes("/status?")))
      return { code: 0, stderr: "", stdout: JSON.stringify([{ total_count: 0, statuses: [] }]) }
    return {
      code: 0,
      stderr: "",
      stdout: JSON.stringify([
        {
          total_count: 150,
          check_runs: [
            {
              name: "build",
              status: "completed",
              conclusion: "success",
              started_at: null,
              completed_at: null,
              html_url: null,
            },
          ],
        },
      ]),
    }
  }
  const facts = await observeGithubReview({
    command,
    directory: "/tmp/project",
    host: "github.com",
    owner: "acme",
    name: "project",
    pullRequestNumber: 4,
    head: oid,
  })
  expect(facts.comments).toHaveLength(112)
  expect(facts.comments.at(-1)?.id).toBe(112)
  expect(facts.reviews[0]).toMatchObject({ updatedAt: "2026-01-02T00:00:00Z" })
  expect(facts.authorLogin).toBe("owner")
})
