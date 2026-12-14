import { expect, test } from "bun:test"
import { githubPrDeliveryHost } from "./host.ts"
import type { StackHostCommand } from "../stack-watch/host.ts"

const repository = "github.com/acme/project"
const remoteURL = "https://github.com/acme/project.git"
const oid = (digit: string) => digit.repeat(40)

function pullRequest(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    number: 21,
    node_id: "PR_21",
    html_url: "https://github.com/acme/project/pull/21",
    state: "open",
    draft: false,
    merged_at: null,
    merge_commit_sha: null,
    base: {
      ref: "feat/base",
      sha: oid("2"),
      repo: { url: "https://api.github.com/repos/acme/project" },
    },
    head: {
      ref: "feat/task-21",
      sha: oid("1"),
      repo: { url: "https://api.github.com/repos/acme/project" },
    },
    ...overrides,
  })
}

function stack(number = 7) {
  return JSON.stringify({
    number,
    base: { ref: "main", sha: oid("a") },
    pull_requests: [
      {
        number: 20,
        html_url: "https://github.com/acme/project/pull/20",
        state: "open",
        draft: false,
        merged_at: null,
        base: {
          ref: "main",
          sha: oid("a"),
          repo: { url: "https://api.github.com/repos/acme/project" },
        },
        head: {
          ref: "feat/base",
          sha: oid("2"),
          repo: { url: "https://api.github.com/repos/acme/project" },
        },
      },
      {
        number: 21,
        html_url: "https://github.com/acme/project/pull/21",
        state: "open",
        draft: false,
        merged_at: null,
        base: {
          ref: "feat/base",
          sha: oid("2"),
          repo: { url: "https://api.github.com/repos/acme/project" },
        },
        head: {
          ref: "feat/task-21",
          sha: oid("1"),
          repo: { url: "https://api.github.com/repos/acme/project" },
        },
      },
      {
        number: 22,
        html_url: "https://github.com/acme/project/pull/22",
        state: "open",
        draft: true,
        merged_at: null,
        base: {
          ref: "feat/task-21",
          sha: oid("1"),
          repo: { url: "https://api.github.com/repos/acme/project" },
        },
        head: {
          ref: "feat/top",
          sha: oid("3"),
          repo: { url: "https://api.github.com/repos/acme/project" },
        },
      },
    ],
  })
}

function commandFor(options: {
  pullRequest?: string
  parent?: string
  repository?: string
  compare?: string
  stack?: string | null
}) {
  const calls: Array<[string, string[]]> = []
  const command: StackHostCommand = async (_directory, executable, args) => {
    calls.push([executable, args])
    if (executable === "git") return { code: 0, stdout: remoteURL, stderr: "" }
    const path = args.find((arg) => arg.startsWith("repos/")) ?? ""
    if (path.endsWith("/pulls/20") && options.parent)
      return { code: 0, stdout: options.parent, stderr: "" }
    if (path.includes("/pulls/"))
      return { code: 0, stdout: options.pullRequest ?? pullRequest(), stderr: "" }
    if (path.includes("/compare/")) return { code: 0, stdout: options.compare ?? "{}", stderr: "" }
    if (path.endsWith("/stacks")) {
      const current = JSON.parse(options.stack ?? stack()) as {
        number: number
        pull_requests: Array<{ number: number }>
      }
      return {
        code: 0,
        stdout:
          options.stack === null
            ? "[]"
            : JSON.stringify([
                {
                  number: current.number,
                  pull_requests: current.pull_requests.map(({ number }) => ({ number })),
                },
              ]),
        stderr: "",
      }
    }
    if (/\/stacks\/\d+$/.test(path)) {
      if (options.stack === null)
        return { code: 1, stdout: "", stderr: "GitHub stack was not found (404)" }
      return { code: 0, stdout: options.stack ?? stack(), stderr: "" }
    }
    return {
      code: 0,
      stdout: JSON.stringify({ full_name: "acme/project", default_branch: "main" }),
      stderr: "",
    }
  }
  return { command, calls }
}

const input = {
  directory: "/tmp/project",
  remote: "github",
  repository,
  pullRequestNumber: 21,
}

test("observes current PR facts and ordered stack neighbors from the remote", async () => {
  const { command, calls } = commandFor({})
  const host = githubPrDeliveryHost(async (directory, executable, args, signal, env) => {
    if (executable === "gh") {
      expect(args[0]).toBe("api")
      expect(env).toMatchObject({ GH_FORCE_TTY: "", CLICOLOR_FORCE: "0", NO_COLOR: "1" })
    } else expect(env).toBeUndefined()
    return command(directory, executable, args, signal, env)
  })
  const result = await host.observePullRequest(input)
  expect(result).toMatchObject({
    repository,
    pullRequestNumber: 21,
    pullRequestID: "PR_21",
    branch: "feat/task-21",
    head: oid("1"),
    base: "feat/base",
    defaultBranch: "main",
    stackStatus: "stacked",
    stack: { number: 7, members: [{ number: 20 }, { number: 21 }, { number: 22 }] },
  })
  expect(calls.some(([, args]) => args.some((arg) => arg.includes("/stacks")))).toBe(true)
  expect(result.containment).toEqual({ status: "not-required" })

  const currentHead = oid("4")
  const changedStack = JSON.parse(stack()) as {
    pull_requests: Array<Record<string, unknown> & { number: number }>
  }
  const changedMember = changedStack.pull_requests.find((entry) => entry.number === 21)!
  changedMember.head = {
    ref: "feat/task-21",
    sha: currentHead,
    repo: { url: "https://api.github.com/repos/acme/project" },
  }
  const changedPullRequest = pullRequest({
    head: {
      ref: "feat/task-21",
      sha: currentHead,
      repo: { url: "https://api.github.com/repos/acme/project" },
    },
  })
  const staleAuthority = {
    repository,
    pullRequestNumber: 21,
    branch: "feat/task-21",
    head: oid("1"),
  }
  const changedHost = commandFor({
    pullRequest: changedPullRequest,
    stack: JSON.stringify(changedStack),
  })
  const changedOpen = await githubPrDeliveryHost(changedHost.command).observePullRequest({
    ...input,
    mergeDestination: { ...staleAuthority, destinationBranch: "main" },
  })
  expect(changedOpen.head).toBe(currentHead)

  const mergedPullRequest = pullRequest({
    state: "closed",
    merged_at: "2026-12-05T00:00:00Z",
    merge_commit_sha: oid("9"),
    head: {
      ref: "feat/task-21",
      sha: currentHead,
      repo: { url: "https://api.github.com/repos/acme/project" },
    },
  })
  const mergedHost = commandFor({ pullRequest: mergedPullRequest, stack: null })
  const mergedDelivery = githubPrDeliveryHost(mergedHost.command)
  const observed = await mergedDelivery.observePullRequest({
    ...input,
    mergeDestination: { ...staleAuthority, destinationBranch: "release" },
  })
  expect(observed).toMatchObject({
    authoritative: true,
    state: "MERGED",
    head: currentHead,
    mergedAt: "2026-12-05T00:00:00Z",
    mergeCommit: oid("9"),
    containment: { status: "not-checked", reason: "merged-pr-head-not-reviewed" },
  })
  expect(mergedHost.calls.some(([, args]) => args.some((arg) => arg.includes("/compare/")))).toBe(
    false,
  )

  for (const mismatch of [
    { repository: "github.com/acme/other" },
    { pullRequestNumber: 20 },
    { branch: "feat/other" },
  ]) {
    await expect(
      mergedDelivery.observePullRequest({
        ...input,
        mergeDestination: { ...staleAuthority, ...mismatch, destinationBranch: "release" },
      }),
    ).rejects.toThrow("authorized merge destination")
  }
})

test("confirms a standalone PR only when stack discovery returns no stack", async () => {
  const { command } = commandFor({ stack: null })
  const result = await githubPrDeliveryHost(command).observePullRequest(input)
  expect(result.stack).toBeUndefined()
  expect(result.stackStatus).toBe("standalone")
  expect(result.authoritative).toBe(true)
})

test("checks a merged PR whose non-default base may have landed in the default branch", async () => {
  const mergeCommit = oid("9")
  const { command, calls } = commandFor({
    stack: null,
    parent: pullRequest({
      number: 20,
      state: "closed",
      merged_at: "2026-12-06T00:00:00Z",
      base: {
        ref: "main",
        sha: oid("a"),
        repo: { url: "https://api.github.com/repos/acme/project" },
      },
      head: {
        ref: "feat/base",
        sha: oid("2"),
        repo: { url: "https://api.github.com/repos/acme/project" },
      },
    }),
    pullRequest: pullRequest({
      state: "closed",
      merged_at: "2026-12-05T00:00:00Z",
      merge_commit_sha: mergeCommit,
      base: {
        ref: "feat/base",
        sha: oid("2"),
        repo: { url: "https://api.github.com/repos/acme/project" },
      },
    }),
    compare: JSON.stringify({ status: "ahead", ahead_by: 4, behind_by: 0 }),
  })
  const result = await githubPrDeliveryHost(command).observePullRequest({
    ...input,
    mergeDestination: {
      repository: "github.com/acme/project",
      pullRequestNumber: 21,
      branch: "feat/task-21",
      head: oid("1"),
      destinationBranch: "feat/base",
    },
  })
  expect(result.containment).toEqual({
    status: "checked",
    contained: true,
    compareStatus: "ahead",
    aheadBy: 4,
    behindBy: 0,
    mergeCommit,
    defaultBranch: "main",
    destinationBranch: "feat/base",
  })
  expect(
    calls.some(([, args]) =>
      args.some((arg) => arg.includes(`/compare/${mergeCommit}...feat%2Fbase`)),
    ),
  ).toBe(true)
  const throughParent = await githubPrDeliveryHost(command).observePullRequest({
    ...input,
    mergeDestination: {
      repository,
      pullRequestNumber: 21,
      branch: "feat/task-21",
      head: oid("1"),
      destinationBranch: undefined,
      mergeParent: { number: 20, branch: "feat/base" },
    },
  })
  expect(throughParent).toMatchObject({
    landedParent: { number: 20, branch: "feat/base", destination: "main" },
    containment: { status: "checked", contained: true, mergeCommit, destinationBranch: "main" },
  })
  expect(
    calls.some(([, args]) => args.includes(`repos/acme/project/compare/${mergeCommit}...main`)),
  ).toBe(true)
})

test("follows the PR after its former stack disappears", async () => {
  const { command } = commandFor({ stack: null })
  const result = await githubPrDeliveryHost(command).observePullRequest(input)
  expect(result.stack).toBeUndefined()
  expect(result.stackStatus).toBe("standalone")
  const moved = await githubPrDeliveryHost(
    commandFor({ stack: stack(8) }).command,
  ).observePullRequest(input)
  expect(moved.stack?.number).toBe(8)
})

test("allows an omitted stack merge OID but rejects contradictory stack evidence", async () => {
  const mergeCommit = oid("9")
  const mergedPullRequest = pullRequest({
    state: "closed",
    merged_at: "2026-12-05T00:00:00Z",
    merge_commit_sha: mergeCommit,
    base: {
      ref: "main",
      sha: oid("a"),
      repo: { url: "https://api.github.com/repos/acme/project" },
    },
  })
  const mergedStack = JSON.parse(stack()) as {
    pull_requests: Array<Record<string, unknown> & { number: number }>
  }
  const member = mergedStack.pull_requests.find((entry) => entry.number === 21)!
  Object.assign(member, {
    state: "closed",
    merged_at: "2026-12-05T00:00:00Z",
    base: {
      ref: "main",
      sha: oid("a"),
      repo: { url: "https://api.github.com/repos/acme/project" },
    },
  })
  const destination = {
    repository,
    pullRequestNumber: 21,
    branch: "feat/task-21",
    head: oid("1"),
    destinationBranch: "main",
  }
  const { command } = commandFor({
    pullRequest: mergedPullRequest,
    stack: JSON.stringify(mergedStack),
    compare: JSON.stringify({ status: "ahead", ahead_by: 2, behind_by: 0 }),
  })
  const observed = await githubPrDeliveryHost(command).observePullRequest({
    ...input,
    mergeDestination: destination,
  })
  expect(observed.mergeCommit).toBe(mergeCommit)
  expect(observed.containment).toMatchObject({
    status: "checked",
    contained: true,
    mergeCommit,
    destinationBranch: "main",
  })

  member.merge_commit_sha = oid("8")
  const conflicting = commandFor({
    pullRequest: mergedPullRequest,
    stack: JSON.stringify(mergedStack),
    compare: JSON.stringify({ status: "ahead", ahead_by: 2, behind_by: 0 }),
  })
  await expect(
    githubPrDeliveryHost(conflicting.command).observePullRequest({
      ...input,
      mergeDestination: destination,
    }),
  ).rejects.toThrow("PR and stack observations disagree")
})

test("a split survivor checks its recorded parent PR before adopting the default base", async () => {
  const { command } = commandFor({
    stack: null,
    pullRequest: pullRequest({
      base: {
        ref: "main",
        sha: oid("a"),
        repo: { url: "https://api.github.com/repos/acme/project" },
      },
    }),
  })
  let landed = false
  const host = githubPrDeliveryHost(async (dir, bin, args, signal) => {
    if (args.includes("repos/acme/project/pulls/20")) {
      return {
        code: 0,
        stderr: "",
        stdout: pullRequest({
          number: 20,
          html_url: "https://github.com/acme/project/pull/20",
          state: landed ? "closed" : "open",
          merged_at: landed ? "2026-12-05T00:00:00Z" : null,
          merge_commit_sha: landed ? oid("c") : null,
          head: {
            ref: "feat/base",
            sha: oid("2"),
            repo: { url: "https://api.github.com/repos/acme/project" },
          },
          base: {
            ref: "main",
            sha: oid("a"),
            repo: { url: "https://api.github.com/repos/acme/project" },
          },
        }),
      }
    }
    return command(dir, bin, args, signal)
  })
  const survivor = { ...input, previousParent: { number: 20, branch: "feat/base" } }
  expect((await host.observePullRequest(survivor)).landedParent).toBeUndefined()
  landed = true
  expect((await host.observePullRequest(survivor)).landedParent).toMatchObject({
    number: 20,
    branch: "feat/base",
    destination: "main",
  })
})

test("reruns only the failed Actions job while its original head is still on the bound PR", async () => {
  const head = oid("a")
  let prHead = head
  let status = "in_progress"
  let attempt = 1
  let jobStatus = "in_progress"
  let conclusion = "failure"
  let annotation = ""
  let latestRunID = 12
  const posts: string[] = []
  const host = githubPrDeliveryHost(async (_directory, _executable, args) => {
    const path = args.at(-1)!
    let result: unknown
    if (path.endsWith("/rerun")) posts.push(path)
    else if (path.endsWith("/actions/runs/12"))
      result = {
        status,
        run_attempt: attempt,
        head_sha: head,
        head_repository: { full_name: "acme/project" },
        workflow_id: 7,
        event: "pull_request",
        conclusion,
      }
    else if (args.some((arg) => arg.endsWith("/actions/runs/12/attempts/1/jobs?per_page=100")))
      result = {
        id: "31",
        name: "build",
        status: jobStatus,
        conclusion: jobStatus === "completed" ? conclusion : null,
      }
    else if (path.endsWith("/check-runs/31/annotations?per_page=100"))
      result = [{ annotation_level: "failure", message: annotation }]
    else if (path.includes("/actions/workflows/7/runs?"))
      result = { workflow_runs: [{ id: latestRunID }] }
    else if (path.endsWith("/pulls/21"))
      result = { state: "open", head: { sha: prHead, repo: { full_name: "acme/project" } } }
    else throw Error(path)
    return { code: 0, stdout: JSON.stringify(result) ?? "", stderr: "" }
  })
  const retry = () =>
    host.retryTestJob!(
      { directory: "/project", remote: "github", repository, pullRequestNumber: 21 },
      head,
      { runID: "12", jobID: "31", name: "build" },
    )
  expect(await retry()).toBe("workflow-active")
  status = "completed"
  expect(await retry()).toBe("workflow-active")
  jobStatus = "completed"
  await retry()
  prHead = oid("b")
  await expect(retry()).rejects.toThrow("bound PR changed")
  prHead = head
  attempt = 2
  await expect(retry()).rejects.toThrow("already on attempt 2")
  expect(posts).toEqual(["repos/acme/project/actions/jobs/31/rerun"])
  attempt = 1
  conclusion = "cancelled"
  annotation = "The operation was canceled."
  await expect(retry()).rejects.toThrow("did not confirm a timeout")
  annotation = "The job has exceeded the maximum execution time of 30m0s"
  latestRunID = 13
  await expect(retry()).rejects.toThrow("no longer the latest run")
  expect(posts).toHaveLength(1)
  latestRunID = 12
  prHead = oid("b")
  await expect(retry()).rejects.toThrow("bound PR changed")
  prHead = head
  await retry()
  expect(posts).toEqual(Array(2).fill("repos/acme/project/actions/jobs/31/rerun"))
})
