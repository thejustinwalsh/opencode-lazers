import { expect, test } from "bun:test"
import { healStackSurvivor } from "./heal.ts"
import type { StackHostCommand } from "./host.ts"

const oid = (digit: string) => digit.repeat(40)
const repository = "github.com/acme/project"

function stack(base: string) {
  return JSON.stringify({
    number: 16,
    base: { ref: "main", repo: { url: "https://api.github.com/repos/acme/project" } },
    pull_requests: [
      {
        number: 3,
        state: "open",
        draft: false,
        merged_at: "2026-12-05T12:00:00Z",
        base: { ref: "main", repo: { url: "https://api.github.com/repos/acme/project" } },
        head: {
          ref: "feat/base",
          sha: oid("a"),
          repo: { url: "https://api.github.com/repos/acme/project" },
        },
      },
      {
        number: 4,
        state: "open",
        draft: false,
        merged_at: null,
        base: { ref: base, repo: { url: "https://api.github.com/repos/acme/project" } },
        head: {
          ref: "feat/child",
          sha: oid("b"),
          repo: { url: "https://api.github.com/repos/acme/project" },
        },
      },
    ],
  })
}

function commandFor(outputs: Array<string | { code: number; stdout: string; stderr: string }>) {
  const calls: Array<[string, string[]]> = []
  const command: StackHostCommand = async (_directory, executable, args) => {
    calls.push([executable, args])
    const output = outputs.shift()
    if (output === undefined) throw new Error("unexpected command")
    return typeof output === "string" ? { code: 0, stdout: output, stderr: "" } : output
  }
  return { calls, command }
}

test("heals a confirmed surviving PR and re-reads the unchanged head", async () => {
  const { calls, command } = commandFor([
    "https://github.com/acme/project.git",
    stack("feat/base"),
    "main",
    "",
    "https://github.com/acme/project.git",
    stack("main"),
  ])
  const result = await healStackSurvivor(
    {
      directory: "/tmp/project",
      remote: "github",
      repository,
      stackNumber: 16,
      survivorPullRequest: 4,
      expectedHead: oid("b"),
    },
    command,
  )
  expect(result).toMatchObject({ pullRequest: 4, base: "main" })
  expect(
    calls.some(
      ([executable, args]) =>
        executable === "gh" &&
        args.includes("edit") &&
        args.includes("--base") &&
        args.includes("main"),
    ),
  ).toBe(true)
})

test("refuses to heal when the survivor head changed", async () => {
  const { command } = commandFor([
    "https://github.com/acme/project.git",
    stack("feat/base"),
    "main",
  ])
  await expect(
    healStackSurvivor(
      {
        directory: "/tmp/project",
        remote: "github",
        repository,
        stackNumber: 16,
        survivorPullRequest: 4,
        expectedHead: oid("c"),
      },
      command,
    ),
  ).rejects.toThrow("head changed")
})

test("repeated confirmed healing is idempotent", async () => {
  const { calls, command } = commandFor([
    "https://github.com/acme/project.git",
    stack("main"),
    "main",
  ])
  const result = await healStackSurvivor(
    {
      directory: "/tmp/project",
      remote: "github",
      repository,
      stackNumber: 16,
      survivorPullRequest: 4,
      expectedHead: oid("b"),
    },
    command,
  )
  expect(result).toMatchObject({ pullRequest: 4, base: "main" })
  expect(calls).toHaveLength(3)
})

test("does not override an unrelated manual base", async () => {
  const { command } = commandFor([
    "https://github.com/acme/project.git",
    stack("other/base"),
    "main",
  ])
  await expect(
    healStackSurvivor(
      {
        directory: "/tmp/project",
        remote: "github",
        repository,
        stackNumber: 16,
        survivorPullRequest: 4,
        expectedHead: oid("b"),
      },
      command,
    ),
  ).rejects.toThrow("different base")
})
