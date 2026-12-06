import { expect, test } from "bun:test"
import { appendStack, linkStack, mergeStack, observeStack, type StackHostCommand } from "./host.ts"

const repository = "github.com/acme/project"
const oid = (digit: string) => digit.repeat(40)

function response(snapshot: {
  number: number
  base: string
  members: Array<{
    number: number
    state?: string
    merged_at?: string | null
    branch: string
    head: string
  }>
}) {
  return JSON.stringify({
    number: snapshot.number,
    base: { ref: snapshot.base, sha: oid("a") },
    pull_requests: snapshot.members.map((member, index) => ({
      number: member.number,
      state: member.state ?? "open",
      draft: false,
      merged_at: member.merged_at ?? null,
      base: {
        ref:
          index === 0 || snapshot.members[index - 1]!.state === "closed"
            ? snapshot.base
            : snapshot.members[index - 1]!.branch,
        repo: { url: "https://api.github.com/repos/acme/project" },
      },
      head: {
        ref: member.branch,
        sha: member.head,
        repo: { url: "https://api.github.com/repos/acme/project" },
      },
    })),
  })
}

function commandFor(outputs: Array<string | { code: number; stdout: string; stderr: string }>) {
  const calls: Array<[string, string[]]> = []
  const command: StackHostCommand = async (_directory, executable, args) => {
    calls.push([executable, args])
    const stdout = outputs.shift()
    if (stdout === undefined) throw new Error(`unexpected ${executable} ${args.join(" ")}`)
    return typeof stdout === "string" ? { code: 0, stdout, stderr: "" } : stdout
  }
  return { calls, command }
}

test("observes an ordered remote stack and preserves member identity", async () => {
  const output = response({
    number: 9,
    base: "main",
    members: [
      { number: 21, branch: "feat/base", head: oid("1") },
      { number: 22, branch: "feat/top", head: oid("2") },
    ],
  })
  const { calls, command } = commandFor(["https://github.com/acme/project.git", output])
  const result = await observeStack(
    {
      directory: "/tmp/project",
      remote: "github",
      repository,
      stackNumber: 9,
      expected: {
        stackNumber: 9,
        trunk: "main",
        members: [
          { number: 21, head: oid("1") },
          { number: 22, branch: "feat/top" },
        ],
      },
    },
    command,
  )
  expect(result).toMatchObject({ status: "observed", snapshot: { stackNumber: 9, trunk: "main" } })
  if (result.status === "observed")
    expect(result.snapshot.members.map((member) => member.number)).toEqual([21, 22])
  expect(calls).toEqual([
    ["git", ["remote", "get-url", "--", "github"]],
    ["gh", ["api", "--hostname", "github.com", "repos/acme/project/stacks/9"]],
  ])
})

test("fails closed when a pull request maps to zero or multiple stacks", async () => {
  const { command } = commandFor([
    "git@github.com:acme/project.git",
    JSON.stringify([
      JSON.parse(
        response({
          number: 1,
          base: "main",
          members: [{ number: 21, branch: "a", head: oid("1") }],
        }),
      ),
      JSON.parse(
        response({
          number: 2,
          base: "main",
          members: [{ number: 22, branch: "b", head: oid("2") }],
        }),
      ),
    ]),
  ])
  const result = await observeStack(
    { directory: "/tmp/project", remote: "github", repository, pullRequest: 21 },
    command,
  )
  expect(result).toMatchObject({ status: "unavailable", stage: "stack" })
  if (result.status === "unavailable") expect(result.reason).toContain("multiple")
})

test("appends only to the observed top and re-reads the remote stack", async () => {
  const before = response({
    number: 9,
    base: "main",
    members: [{ number: 21, branch: "feat/base", head: oid("1") }],
  })
  const after = response({
    number: 9,
    base: "main",
    members: [
      { number: 21, branch: "feat/base", head: oid("1") },
      { number: 22, branch: "feat/top", head: oid("2") },
    ],
  })
  const { calls, command } = commandFor([
    "https://github.com/acme/project.git",
    before,
    "",
    "https://github.com/acme/project.git",
    after,
  ])
  const result = await appendStack(
    {
      directory: "/tmp/project",
      remote: "github",
      repository,
      stackNumber: 9,
      pullRequests: [22],
      expectedMembers: [21],
      expected: { members: [{ number: 21, head: oid("1") }] },
    },
    command,
  )
  expect(result.members.map((member) => member.number)).toEqual([21, 22])
  expect(calls[2]).toEqual(["gh", ["stack", "link", "9", "22", "--remote", "github"]])
})

test("scopes a partial merge and refuses a changed member span", async () => {
  const before = response({
    number: 9,
    base: "main",
    members: [
      { number: 21, branch: "feat/base", head: oid("1") },
      { number: 22, branch: "feat/top", head: oid("2") },
      { number: 23, branch: "feat/last", head: oid("3") },
      { number: 24, branch: "feat/suffix", head: oid("4") },
      { number: 25, branch: "feat/tail", head: oid("5") },
    ],
  })
  const merged = response({
    number: 9,
    base: "main",
    members: [
      {
        number: 21,
        branch: "feat/base",
        head: oid("1"),
        state: "closed",
        merged_at: "2026-12-05T00:00:00Z",
      },
      {
        number: 22,
        branch: "feat/top",
        head: oid("2"),
        state: "closed",
        merged_at: "2026-12-05T00:00:01Z",
      },
      { number: 23, branch: "feat/last", head: oid("3") },
      { number: 24, branch: "feat/suffix", head: oid("9") },
      { number: 26, branch: "feat/new-tail", head: oid("6") },
    ],
  })
  const { calls, command } = commandFor([
    "https://github.com/acme/project.git",
    before,
    { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" },
    "",
    "https://github.com/acme/project.git",
    merged,
  ])
  const result = await mergeStack(
    {
      directory: "/tmp/project",
      remote: "github",
      repository,
      stackNumber: 9,
      targetPullRequest: 22,
      mergeMethod: "squash",
      expected: {
        trunk: "main",
        trunkHead: oid("a"),
        members: [{ number: 21 }, { number: 22 }, { number: 23 }, { number: 24 }, { number: 25 }],
      },
      expectedMembers: [
        { number: 21, branch: "feat/base", head: oid("1") },
        { number: 22, branch: "feat/top", head: oid("2") },
        { number: 23, branch: "feat/last", head: oid("3") },
      ],
    },
    command,
  )
  expect(result?.members.slice(0, 2).every((member) => member.state === "MERGED")).toBe(true)
  expect(calls[3]).toEqual(["gh", ["stack", "merge", "22", "--yes", "--squash"]])
})

test("does not mutate when the recorded stack membership is stale", async () => {
  const current = response({
    number: 9,
    base: "main",
    members: [{ number: 21, branch: "feat/base", head: oid("9") }],
  })
  const { calls, command } = commandFor(["https://github.com/acme/project.git", current])
  await expect(
    appendStack(
      {
        directory: "/tmp/project",
        remote: "github",
        repository,
        stackNumber: 9,
        pullRequests: [22],
        expectedMembers: [21],
        expected: { members: [{ number: 21, head: oid("1") }] },
      },
      command,
    ),
  ).rejects.toThrow("changed")
  expect(calls).toHaveLength(2)
})

test("links a parent and child using full pull request URLs", async () => {
  const stack = response({
    number: 9,
    base: "main",
    members: [
      { number: 21, branch: "feat/base", head: oid("1") },
      { number: 22, branch: "feat/top", head: oid("2") },
    ],
  })
  const { calls, command } = commandFor([
    "",
    "https://github.com/acme/project.git",
    JSON.stringify([JSON.parse(stack)]),
    stack,
  ])
  const result = await linkStack(
    {
      directory: "/tmp/project",
      remote: "github",
      repository,
      parentPullRequest: 21,
      childPullRequest: 22,
    },
    command,
  )
  expect(result.stackNumber).toBe(9)
  expect(calls[0]).toEqual([
    "gh",
    [
      "stack",
      "link",
      "https://github.com/acme/project/pull/21",
      "https://github.com/acme/project/pull/22",
      "--remote",
      "github",
    ],
  ])
})

test("rejects a changed selected prefix while allowing suffix drift", async () => {
  const before = response({
    number: 9,
    base: "main",
    members: [
      { number: 21, branch: "feat/base", head: oid("1") },
      { number: 22, branch: "feat/top", head: oid("9") },
      { number: 23, branch: "feat/suffix", head: oid("3") },
    ],
  })
  const { calls, command } = commandFor(["https://github.com/acme/project.git", before])
  await expect(
    mergeStack(
      {
        directory: "/tmp/project",
        remote: "github",
        repository,
        stackNumber: 9,
        targetPullRequest: 22,
        mergeMethod: "squash",
        expectedMembers: [
          { number: 21, branch: "feat/base", head: oid("1"), base: "release" },
          { number: 22, branch: "feat/top", head: oid("2") },
        ],
      },
      command,
    ),
  ).rejects.toThrow("changed")
  expect(calls).toHaveLength(2)
})

test("refuses a merge when the recorded destination changed", async () => {
  const before = response({
    number: 9,
    base: "release",
    members: [{ number: 21, branch: "feat/base", head: oid("1") }],
  })
  const { calls, command } = commandFor(["https://github.com/acme/project.git", before])
  await expect(
    mergeStack(
      {
        directory: "/tmp/project",
        remote: "github",
        repository,
        stackNumber: 9,
        targetPullRequest: 21,
        mergeMethod: "merge",
        expectedTrunk: "main",
        expectedMembers: [{ number: 21, branch: "feat/base", head: oid("1") }],
      },
      command,
    ),
  ).rejects.toThrow("destination changed")
  expect(calls).toHaveLength(2)
})
