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
