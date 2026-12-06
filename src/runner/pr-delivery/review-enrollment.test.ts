import { expect, test } from "bun:test"
import { enrollPullRequest } from "./review-enrollment.ts"
import type { StackHostCommand } from "../stack-watch/host.ts"

const input = {
  directory: "/tmp/project",
  remote: "github",
  repository: "github.com/acme/project",
  pullRequestNumber: 21,
  expectedHead: "a".repeat(40),
  expectedBaseBranch: "main",
  expectedBaseRevision: "b".repeat(40),
}
function commandFor(
  draft: boolean,
  calls: string[][],
  checks: unknown[] = [{ name: "build", state: "SUCCESS", bucket: "pass" }],
  checkCode = 0,
): StackHostCommand {
  return async (_dir, executable, args) => {
    calls.push([executable, ...args])
    const joined = args.join(" ")
    if (joined.includes("pulls/21/requested_reviewers"))
      return { code: 0, stdout: "{}", stderr: "" }
    if (args.includes("ready")) return { code: 0, stdout: "", stderr: "" }
    if (executable === "gh" && args[0] === "pr")
      return {
        code: checkCode,
        stdout: JSON.stringify(checks),
        stderr: "",
      }
    return {
      code: 0,
      stdout: JSON.stringify({
        number: 21,
        state: "open",
        draft,
        head: { sha: "a".repeat(40) },
        base: { ref: "main", sha: "b".repeat(40) },
        requested_reviewers: [],
        requested_teams: [],
      }),
      stderr: "",
    }
  }
}

test("waits for configured draft checks before promotion", async () => {
  const calls: string[][] = []
  const result = await enrollPullRequest(
    { ...input, policy: { promoteDraft: true, draftChecks: ["test"] } },
    commandFor(true, calls),
  )
  expect(result).toMatchObject({ status: "pending", promoted: false, missingChecks: ["test"] })
  expect(calls.some((call) => call.includes("PATCH"))).toBe(false)
})

test("waits for the first registered check while surfacing GitHub access errors", async () => {
  const calls: string[][] = []
  const base = commandFor(true, calls)
  const run = (stderr: string) =>
    enrollPullRequest(
      { ...input, policy: { promoteDraft: true, draftChecks: ["build"] } },
      (dir, executable, args, signal) =>
        args[0] === "pr" && args[1] === "checks"
          ? Promise.resolve({ code: 1, stdout: "", stderr })
          : base(dir, executable, args, signal),
    )
  expect(await run("no checks reported on the 'fix/topic' branch")).toMatchObject({
    status: "pending",
    promoted: false,
    missingChecks: ["build"],
  })
  await expect(run("HTTP 403: Resource not accessible")).rejects.toThrow("HTTP 403")
  expect(calls.some((call) => call.includes("ready"))).toBe(false)
})

test("keeps a pending check pending for gh checks exit 8", async () => {
  const calls: string[][] = []
  const result = await enrollPullRequest(
    { ...input, policy: { promoteDraft: true, draftChecks: ["build"] } },
    commandFor(true, calls, [{ name: "build", state: "IN_PROGRESS", bucket: "pending" }], 8),
  )
  expect(result).toMatchObject({
    status: "pending",
    promoted: false,
    missingChecks: [],
    failedChecks: [],
    pendingChecks: ["build"],
  })
  expect(calls.some((call) => call.includes("ready"))).toBe(false)
})

test("reports a failed check for gh checks exit 1", async () => {
  const calls: string[][] = []
  const result = await enrollPullRequest(
    { ...input, policy: { promoteDraft: true, draftChecks: ["build"] } },
    commandFor(
      true,
      calls,
      [
        { name: "build", state: "FAILURE", bucket: "fail" },
        { name: "build", state: "SUCCESS", bucket: "pass" },
      ],
      1,
    ),
  )
  expect(result).toMatchObject({
    status: "pending",
    promoted: false,
    missingChecks: [],
    failedChecks: ["build"],
    pendingChecks: [],
  })
  expect(calls.some((call) => call.includes("ready"))).toBe(false)
})

test("promotes after draft checks pass without requesting reviewers while still draft", async () => {
  const calls: string[][] = []
  const result = await enrollPullRequest(
    {
      ...input,
      policy: {
        promoteDraft: true,
        draftChecks: ["build"],
        reviewers: ["pullfrog", "team:platform"],
      },
    },
    commandFor(true, calls),
  )
  expect(result).toMatchObject({
    status: "updated",
    promoted: true,
    requestedReviewers: [],
  })
  expect(calls.filter((call) => call.includes("POST")).length).toBe(0)
  expect(calls.some((call) => call.includes("ready"))).toBe(true)
})

test("requests configured reviewers after a PR is ready", async () => {
  const calls: string[][] = []
  const result = await enrollPullRequest(
    { ...input, policy: { reviewers: ["alice", "team:platform"] } },
    commandFor(false, calls),
  )
  expect(result.requestedReviewers).toEqual(["alice", "team:platform"])
  const posts = calls.filter((call) => call.includes("POST"))
  expect(posts.length).toBe(1)
  expect(posts[0]).toContain("reviewers[]=alice")
  expect(posts[0]).toContain("team_reviewers[]=platform")
})

test("does not repeat active reviewer requests", async () => {
  const calls: string[][] = []
  const command: StackHostCommand = async (_dir, executable, args) => {
    calls.push([executable, ...args])
    return {
      code: 0,
      stdout: JSON.stringify({
        number: 21,
        state: "open",
        draft: false,
        head: { sha: "a".repeat(40) },
        base: { ref: "main", sha: "b".repeat(40) },
        requested_reviewers: [{ login: "pullfrog" }],
        requested_teams: [{ slug: "platform" }],
      }),
      stderr: "",
    }
  }
  const result = await enrollPullRequest(
    { ...input, policy: { reviewers: ["pullfrog", "team:platform"] } },
    command,
  )
  expect(result.requestedReviewers).toEqual([])
  expect(calls.some((call) => call.includes("requested_reviewers"))).toBe(false)
})

test("does not re-request a reviewer whose submitted review was removed", async () => {
  const calls: string[][] = []
  const result = await enrollPullRequest(
    { ...input, policy: { reviewers: ["pullfrog"], reviewedReviewers: ["pullfrog"] } },
    commandFor(false, calls),
  )
  expect(result.requestedReviewers).toEqual([])
  expect(calls.some((call) => call.includes("POST"))).toBe(false)
})

test("refuses a remote head that moved after the task observation", async () => {
  const command: StackHostCommand = async (_dir, executable, args) => {
    if (executable === "gh" && args[0] === "pr") return { code: 0, stdout: "[]", stderr: "" }
    return {
      code: 0,
      stdout: JSON.stringify({
        number: 21,
        state: "open",
        draft: false,
        head: { sha: "b".repeat(40) },
        base: { ref: "main", sha: "b".repeat(40) },
        requested_reviewers: [],
        requested_teams: [],
      }),
      stderr: "",
    }
  }
  await expect(
    enrollPullRequest({ ...input, policy: { reviewers: ["alice"] } }, command),
  ).rejects.toThrow("head changed")
})

test("refuses a remote base revision that moved before enrollment", async () => {
  const calls: string[][] = []
  const command: StackHostCommand = async (_dir, executable, args) => {
    calls.push([executable, ...args])
    return {
      code: 0,
      stdout: JSON.stringify({
        number: 21,
        state: "open",
        draft: false,
        head: { sha: "a".repeat(40) },
        base: { ref: "main", sha: "c".repeat(40) },
        requested_reviewers: [],
        requested_teams: [],
      }),
      stderr: "",
    }
  }
  await expect(
    enrollPullRequest({ ...input, policy: { reviewers: ["alice"] } }, command),
  ).rejects.toThrow("base revision changed")
  expect(calls.some((call) => call.includes("POST"))).toBe(false)
})

test("a lost ready response can only be confirmed by the same open PR comparison", async () => {
  for (const [name, change, failure] of [
    ["still draft", {}, "response lost"],
    ["closed", { state: "closed", draft: false }, "no longer open"],
    ["head changed", { draft: false, head: { sha: "c".repeat(40) } }, "head changed"],
    [
      "base changed",
      { draft: false, base: { ref: "main", sha: "c".repeat(40) } },
      "base revision changed",
    ],
    ["missing draft state", { draft: null }, "invalid"],
  ] as const) {
    const calls: string[][] = []
    const original = commandFor(true, calls)
    let readyCalls = 0
    const command: StackHostCommand = async (dir, exe, args, signal) => {
      if (args.includes("ready")) {
        readyCalls++
        return { code: 1, stderr: "response lost", stdout: "" }
      }
      const result = await original(dir, exe, args, signal)
      if (readyCalls)
        return { ...result, stdout: JSON.stringify({ ...JSON.parse(result.stdout), ...change }) }
      return result
    }
    await expect(
      enrollPullRequest({ ...input, policy: { promoteDraft: true } }, command),
    ).rejects.toThrow(failure)
    expect(readyCalls, name).toBe(1)
  }
})

test("a lost reviewer response retries only the missing assignment on the next poll", async () => {
  for (const partial of [false, true]) {
    const posts: string[][] = []
    const command: StackHostCommand = async (dir, exe, args, signal) => {
      if (args.includes("POST")) {
        posts.push(
          args.filter(
            (arg) => arg.startsWith("reviewers[]=") || arg.startsWith("team_reviewers[]="),
          ),
        )
        return { code: 1, stderr: "lost POST acknowledgement", stdout: "" }
      }
      const result = await commandFor(false, [])(dir, exe, args, signal)
      const facts = JSON.parse(result.stdout)
      if (posts.length) facts.requested_reviewers = [{ login: "alice" }]
      if (posts.length > (partial ? 1 : 0)) facts.requested_teams = [{ slug: "platform" }]
      return { ...result, stdout: JSON.stringify(facts) }
    }
    const run = () =>
      enrollPullRequest({ ...input, policy: { reviewers: ["alice", "team:platform"] } }, command)
    if (partial) await expect(run()).rejects.toThrow("lost POST acknowledgement")
    expect((await run()).requestedReviewers).toEqual(
      partial ? ["team:platform"] : ["alice", "team:platform"],
    )
    expect((await run()).requestedReviewers).toEqual([])
    expect(posts).toEqual(
      partial
        ? [["reviewers[]=alice", "team_reviewers[]=platform"], ["team_reviewers[]=platform"]]
        : [["reviewers[]=alice", "team_reviewers[]=platform"]],
    )
  }
})
