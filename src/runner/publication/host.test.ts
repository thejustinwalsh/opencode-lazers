import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { expect, test } from "bun:test"
import { publishReviewedCommit, type HostCommand, type PublicationInput } from "./host.ts"

const execFileAsync = promisify(execFile)

const commit = "a".repeat(40)
const input: PublicationInput = {
  directory: "/repo",
  remote: "github",
  repository: "github.com/acme/widget",
  branch: "feat/widget",
  baseBranch: "main",
  reviewedCommit: commit,
  title: "feat: publish widget",
  body: "Reviewed candidate",
}

async function realGit(directory: string, args: string[]) {
  try {
    const result = await execFileAsync("git", args, { cwd: directory })
    return { code: 0, stdout: String(result.stdout).trim(), stderr: String(result.stderr).trim() }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string }
    return {
      code: failure.code ?? 1,
      stdout: failure.stdout?.trim() ?? "",
      stderr: failure.stderr?.trim() ?? "",
    }
  }
}

function fakeHost(
  options: {
    remoteHead?: string
    list?: unknown[]
    pushCode?: number
    createCode?: number
    createURL?: string
    fetchURL?: string
    pushURL?: string
    ancestor?: boolean
    remoteAdvanced?: boolean
    branchAncestor?: boolean
    baseHead?: string
    missingBase?: boolean
  } = {},
) {
  const calls: string[][] = []
  let remoteHead = options.remoteHead
  let missingBase = options.missingBase
  let list = options.list ?? []
  const command: HostCommand = async (_directory, executable, args) => {
    calls.push([executable, ...args])
    if (executable === "git" && args[0] === "check-ref-format")
      return { code: 0, stdout: "", stderr: "" }
    if (executable === "git" && args[0] === "config") return { code: 1, stdout: "", stderr: "" }
    if (executable === "git" && args[0] === "remote" && args[1] === "get-url")
      return {
        code: 0,
        stdout: args.includes("--push")
          ? (options.pushURL ?? "git@github.com:acme/widget.git")
          : (options.fetchURL ?? "https://github.com/acme/widget.git"),
        stderr: "",
      }
    if (executable === "git" && args[0] === "cat-file")
      return {
        code: missingBase && args[2] === `${options.baseHead}^{commit}` ? 1 : 0,
        stdout: "",
        stderr: "",
      }
    if (executable === "git" && args[0] === "fetch") {
      missingBase = false
      return { code: 0, stdout: "", stderr: "" }
    }
    if (executable === "git" && args[0] === "merge-base") {
      if (args[3] === remoteHead && options.remoteAdvanced === false)
        return { code: 1, stdout: "", stderr: "" }
      const branchCheck = args[2] === remoteHead
      const isAncestor = branchCheck ? options.branchAncestor !== false : options.ancestor !== false
      return { code: isAncestor ? 0 : 1, stdout: "", stderr: "" }
    }
    if (executable === "git" && args[0] === "ls-remote") {
      const ref = args.at(-1)
      if (ref === "refs/heads/main") {
        const base = options.baseHead ?? "c".repeat(40)
        return { code: 0, stdout: `${base}\t${ref}`, stderr: "" }
      }
      return {
        code: 0,
        stdout: remoteHead ? `${remoteHead}\trefs/heads/feat/widget` : "",
        stderr: "",
      }
    }
    if (executable === "git" && args[0] === "push") {
      const next = args.at(-1)?.split(":")[0] ?? commit
      if (options.pushCode && options.pushCode !== 0) {
        remoteHead = next
        return { code: options.pushCode, stdout: "", stderr: "connection lost" }
      }
      remoteHead = next
      list = list.map((item) =>
        item && typeof item === "object"
          ? { ...(item as Record<string, unknown>), headRefOid: next }
          : item,
      )
      return { code: 0, stdout: "", stderr: "" }
    }
    if (executable === "gh" && args[0] === "pr" && args[1] === "list")
      return { code: 0, stdout: JSON.stringify(list), stderr: "" }
    if (executable === "gh" && args[0] === "pr" && args[1] === "create") {
      if (options.createCode && options.createCode !== 0) {
        if (!options.createURL) list = [pullRequest()]
        return { code: options.createCode, stdout: options.createURL ?? "", stderr: "request lost" }
      }
      list = [{ ...pullRequest(), url: options.createURL ?? pullRequest().url }]
      return { code: 0, stdout: options.createURL ?? pullRequest().url, stderr: "" }
    }
    if (executable === "gh" && args[0] === "pr" && args[1] === "view")
      return { code: 0, stdout: JSON.stringify(list[0] ?? pullRequest()), stderr: "" }
    return { code: 127, stdout: "", stderr: "unexpected command" }
  }
  return { command, calls }
}

function pullRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: "PR_kwDO123",
    number: 12,
    url: "https://github.com/acme/widget/pull/12",
    title: "feat: publish widget",
    state: "OPEN",
    isDraft: true,
    isCrossRepository: false,
    baseRefName: "main",
    headRefName: "feat/widget",
    headRefOid: commit,
    headRepository: { nameWithOwner: "acme/widget" },
    ...overrides,
  }
}

test("publishes the reviewed OID without force and creates a draft PR", async () => {
  const fake = fakeHost()
  const result = await publishReviewedCommit(input, fake.command)
  expect(result.pullRequest).toMatchObject({ number: 12, headRefOid: commit, isDraft: true })
  const push = fake.calls.find((call) => call[0] === "git" && call[1] === "push")
  expect(push).toEqual([
    "git",
    "push",
    "--no-follow-tags",
    "--recurse-submodules=no",
    "--",
    "git@github.com:acme/widget.git",
    `${commit}:refs/heads/feat/widget`,
  ])
  expect(push).not.toContain("--force")
})

test("does not invoke host tools after publication abort", async () => {
  const fake = fakeHost()
  await expect(publishReviewedCommit(input, fake.command, AbortSignal.abort())).rejects.toThrow(
    "Publication aborted",
  )
  expect(fake.calls).toHaveLength(0)
})

test("reconciles a lost push acknowledgement from the remote head", async () => {
  const fake = fakeHost({ pushCode: 1, remoteHead: "b".repeat(40) })
  const result = await publishReviewedCommit(input, fake.command)
  expect(result.remoteHead).toBe(commit)
  expect(result.pushAcknowledged).toBe(false)
})

test("accepts a reviewed remote head after a previous-head acknowledgement loss", async () => {
  const fake = fakeHost({ remoteHead: commit })
  const result = await publishReviewedCommit(
    { ...input, expectedRemoteHead: "b".repeat(40) },
    fake.command,
  )
  expect(result.remoteHead).toBe(commit)
  expect(fake.calls.some((call) => call[0] === "git" && call[1] === "push")).toBe(false)
})

test("publishes a descendant from the verified rewritten tip without replacing its bound PR", async () => {
  const rewrittenHead = "b".repeat(40)
  const descendant = "d".repeat(40)
  const fake = fakeHost({
    remoteHead: rewrittenHead,
    list: [pullRequest({ headRefOid: rewrittenHead })],
  })
  const result = await publishReviewedCommit(
    {
      ...input,
      reviewedCommit: descendant,
      expectedRemoteHead: rewrittenHead,
      boundPullRequest: {
        id: "github:acme/widget#12",
        number: 12,
        url: "https://github.com/Acme/Widget/pull/12",
      },
    },
    fake.command,
  )
  expect(result.pullRequest).toMatchObject({
    id: "PR_kwDO123",
    number: 12,
    url: "https://github.com/acme/widget/pull/12",
    headRefOid: descendant,
  })
  const push = fake.calls.find((call) => call[0] === "git" && call[1] === "push")!
  expect(push).toContain(`--force-with-lease=refs/heads/feat/widget:${rewrittenHead}`)
  expect(push).not.toContain("--force")
})

test("refuses a remote branch that moved after review", async () => {
  const fake = fakeHost({ branchAncestor: false, remoteHead: "b".repeat(40) })
  await expect(publishReviewedCommit(input, fake.command)).rejects.toThrow("remote branch moved")
  expect(fake.calls.some((call) => call[0] === "git" && call[1] === "push")).toBe(false)
})

test("refuses divergent fetch and push repositories", async () => {
  const fake = fakeHost({ pushURL: "git@github.com:other/widget.git" })
  await expect(publishReviewedCommit(input, fake.command)).rejects.toThrow(
    "fetch and push repositories differ",
  )
})

test("rejects an existing PR whose head is not the reviewed commit", async () => {
  const fake = fakeHost({ list: [pullRequest({ headRefOid: "b".repeat(40) })] })
  await expect(
    publishReviewedCommit({ ...input, expectedRemoteHead: commit }, fake.command),
  ).rejects.toThrow("different head")
})

test("recovers a lost PR creation acknowledgement by looking it up", async () => {
  const fake = fakeHost({ createCode: 1, createURL: "https://github.com/acme/widget/pull/12" })
  const result = await publishReviewedCommit(input, fake.command)
  expect(result.pullRequest.url).toBe("https://github.com/acme/widget/pull/12")
})

test("recovers when PR creation returns no acknowledgement or URL", async () => {
  const fake = fakeHost({ createCode: 1 })
  const result = await publishReviewedCommit(input, fake.command)
  expect(result.pullRequest.number).toBe(12)
})

test("rejects a pull request from a fork with the same branch name", async () => {
  const fake = fakeHost({
    list: [pullRequest({ headRepository: { nameWithOwner: "fork/widget" } })],
  })
  await expect(
    publishReviewedCommit({ ...input, expectedRemoteHead: commit }, fake.command),
  ).rejects.toThrow("not from the recorded repository")
})

test("holds a pull request that targets a different base", async () => {
  const fake = fakeHost({ list: [pullRequest({ baseRefName: "release" })] })
  await expect(publishReviewedCommit(input, fake.command)).rejects.toThrow("different base")
  expect(fake.calls.some((call) => call[0] === "git" && call[1] === "push")).toBe(false)
})

test("holds a closed or merged pull request instead of creating another", async () => {
  const fake = fakeHost({ list: [pullRequest({ state: "MERGED" })] })
  await expect(publishReviewedCommit(input, fake.command)).rejects.toThrow("must be dispositioned")
  expect(
    fake.calls.some((call) => call[0] === "gh" && call[1] === "pr" && call[2] === "create"),
  ).toBe(false)
})

test("recovers a merged descendant PR after its publication branch was removed", async () => {
  const merged = "d".repeat(40)
  const head = "e".repeat(40)
  const pr = pullRequest({ state: "MERGED", headRefOid: head, mergeCommit: { oid: merged } })
  const recovered = fakeHost({ list: [pr] })
  expect(await publishReviewedCommit(input, recovered.command)).toMatchObject({
    remoteHead: head,
    pushAcknowledged: false,
    pullRequest: { number: 12, state: "MERGED" },
  })
  expect(recovered.calls).toContainEqual([
    "git",
    "merge-base",
    "--is-ancestor",
    merged,
    "c".repeat(40),
  ])
  expect(recovered.calls).toContainEqual(["git", "merge-base", "--is-ancestor", commit, head])
  expect(recovered.calls).toContainEqual(["git", "merge-base", "--is-ancestor", commit, merged])
  const unrelated = fakeHost({ list: [pr], ancestor: false })
  await expect(publishReviewedCommit(input, unrelated.command)).rejects.toThrow(
    "must be dispositioned",
  )
  for (const host of [recovered, unrelated]) {
    expect(host.calls.some(([tool, command]) => tool === "git" && command === "push")).toBe(false)
    expect(host.calls.some(([, , action]) => action === "create")).toBe(false)
  }
})

test("holds a reviewed commit when the target base is no longer contained", async () => {
  const baseHead = "c".repeat(40)
  const fake = fakeHost({ ancestor: false, missingBase: true, baseHead })
  await expect(publishReviewedCommit(input, fake.command)).rejects.toThrow(
    `Current main: ${baseHead}`,
  )
  expect(fake.calls).toContainEqual([
    "git",
    "fetch",
    "--no-tags",
    "--no-write-fetch-head",
    "--",
    "git@github.com:acme/widget.git",
    "refs/heads/main",
  ])
  expect(fake.calls.some((call) => call[0] === "git" && call[1] === "push")).toBe(false)
})

test("requires a same-repository head identity", async () => {
  const fake = fakeHost({ list: [pullRequest({ isCrossRepository: undefined })] })
  await expect(publishReviewedCommit(input, fake.command)).rejects.toThrow(
    "not from the recorded repository",
  )
})

test.each(["unchanged", "advanced", "rewritten", "divergent", "unconfirmed"] as const)(
  "publishes only continuous history to a bound PR (%s)",
  async (movement) => {
    const old = "b".repeat(40)
    const pull = pullRequest({ headRefOid: movement === "unconfirmed" ? commit : old })
    const fake = fakeHost({
      list: [pull],
      remoteHead: old,
      remoteAdvanced: movement !== "rewritten",
      branchAncestor: movement !== "divergent",
    })
    const publish = publishReviewedCommit(
      {
        ...input,
        expectedRemoteHead: movement === "unchanged" ? old : "d".repeat(40),
        boundPullRequest: {
          id: "PR_kwDO123",
          number: 12,
          url: "https://github.com/acme/widget/pull/12",
        },
      },
      fake.command,
    )
    if (movement === "advanced" || movement === "unchanged") {
      expect((await publish).pullRequest.headRefOid).toBe(commit)
    } else {
      await expect(publish).rejects.toThrow("remote branch moved")
      expect(fake.calls.some(([tool, action]) => tool === "git" && action === "push")).toBe(false)
    }
  },
)

const localScenarios = [
  "new branch",
  "rollback of advanced tip",
  "rollback of expected tip",
  "late divergent movement",
] as const

async function publishThroughLocalRemote(scenario: (typeof localScenarios)[number]) {
  const root = await mkdtemp(join(tmpdir(), "lazers-host-test-"))
  const checkout = join(root, "checkout")
  const bare = join(root, "remote.git")
  await mkdir(checkout)
  let pull: Record<string, unknown> | undefined
  try {
    await realGit(root, ["init", "--bare", bare])
    await realGit(checkout, ["init", "-b", "main"])
    await realGit(checkout, ["config", "user.name", "Test"])
    await realGit(checkout, ["config", "user.email", "test@example.invalid"])
    await writeFile(join(checkout, "README.md"), "base\n")
    await realGit(checkout, ["add", "README.md"])
    await realGit(checkout, ["commit", "-m", "chore: base"])
    const base = (await realGit(checkout, ["rev-parse", "HEAD"])).stdout
    await realGit(checkout, ["checkout", "-b", "feat/widget"])
    await realGit(checkout, ["commit", "--allow-empty", "-m", "feat: advance published branch"])
    const advanced = (await realGit(checkout, ["rev-parse", "HEAD"])).stdout
    await writeFile(join(checkout, "README.md"), "reviewed\n")
    await realGit(checkout, ["commit", "-am", "feat: widget"])
    const reviewed = (await realGit(checkout, ["rev-parse", "HEAD"])).stdout
    let diverged: string | undefined
    if (scenario === "late divergent movement") {
      await realGit(checkout, ["checkout", "-b", "concurrent", "main"])
      await writeFile(join(checkout, "README.md"), "concurrent change\n")
      await realGit(checkout, ["commit", "-am", "feat: concurrent branch movement"])
      diverged = (await realGit(checkout, ["rev-parse", "HEAD"])).stdout
      await realGit(checkout, ["checkout", "feat/widget"])
    }
    await realGit(checkout, ["remote", "add", "github", "https://github.com/acme/widget.git"])
    await realGit(checkout, [
      "remote",
      "set-url",
      "--push",
      "github",
      "https://github.com/acme/widget.git",
    ])
    await realGit(checkout, ["push", bare, `${base}:refs/heads/main`])
    const rollback = scenario !== "new branch"
    if (rollback) {
      expect(
        (await realGit(checkout, ["push", bare, `${advanced}:refs/heads/feat/widget`])).code,
      ).toBe(0)
      pull = pullRequest({ headRefOid: advanced })
    }
    const command: HostCommand = async (directory, executable, args) => {
      if (executable === "gh") {
        if (args[0] === "pr" && args[1] === "list")
          return { code: 0, stdout: JSON.stringify(pull ? [pull] : []), stderr: "" }
        if (args[0] === "pr" && args[1] === "create") {
          pull = pullRequest({ headRefOid: reviewed })
          return { code: 0, stdout: String(pull.url), stderr: "" }
        }
        if (args[0] === "pr" && args[1] === "view")
          return { code: 0, stdout: JSON.stringify(pull), stderr: "" }
      }
      if (executable !== "git") return { code: 127, stdout: "", stderr: "unexpected executable" }
      const rewritten = [...args]
      if (args[0] === "ls-remote") rewritten[2] = bare
      if (args[0] === "push") {
        const separator = rewritten.indexOf("--")
        rewritten[separator + 1] = bare
        if (rollback) {
          const movedTo = diverged ?? base
          if (diverged)
            expect(
              (await realGit(checkout, ["push", bare, `${diverged}:refs/heads/concurrent`])).code,
            ).toBe(0)
          expect(
            (await realGit(bare, ["update-ref", "refs/heads/feat/widget", movedTo, advanced])).code,
          ).toBe(0)
        }
      }
      const result = await realGit(directory, rewritten)
      if (args[0] === "push" && result.code === 0 && pull) pull.headRefOid = reviewed
      return result
    }
    const publish = publishReviewedCommit(
      {
        ...input,
        directory: checkout,
        reviewedCommit: reviewed,
        ...(rollback && {
          expectedRemoteHead: scenario === "rollback of advanced tip" ? base : advanced,
          boundPullRequest: pullRequest(),
        }),
      },
      command,
    )
    if (rollback) {
      await expect(publish).rejects.toThrow(
        "The remote branch does not contain the reviewed commit",
      )
    } else {
      expect((await publish).pullRequest.headRefOid).toBe(reviewed)
    }
    const remoteAfterPush = (
      await realGit(checkout, ["ls-remote", bare, "refs/heads/feat/widget"])
    ).stdout.split(/\s+/)[0]
    expect(remoteAfterPush).toBe(
      scenario === "late divergent movement" ? diverged : rollback ? base : reviewed,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test.each(localScenarios)(
  "publishes through a real local bare Git remote with fake GitHub (%s)",
  publishThroughLocalRemote,
)

test("accepts a verified same-tree sibling restack without pushing the obsolete commit", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazers-restacked-publication-"))
  const checkout = join(root, "checkout")
  const bare = join(root, "remote.git")
  await mkdir(checkout)
  try {
    await realGit(root, ["init", "--bare", bare])
    await realGit(checkout, ["init", "-b", "main"])
    await realGit(checkout, ["config", "user.name", "Test"])
    await realGit(checkout, ["config", "user.email", "test@example.invalid"])
    await writeFile(join(checkout, "README.md"), "base\n")
    await realGit(checkout, ["add", "README.md"])
    await realGit(checkout, ["commit", "-m", "chore: base"])

    await realGit(checkout, ["checkout", "-b", "feature/parent"])
    await writeFile(join(checkout, "parent.txt"), "parent\n")
    await realGit(checkout, ["add", "parent.txt"])
    await realGit(checkout, ["commit", "-m", "feat: parent"])
    const parent = (await realGit(checkout, ["rev-parse", "HEAD"])).stdout

    await realGit(checkout, ["checkout", "-b", "feat/widget"])
    await writeFile(join(checkout, "widget.txt"), "reviewed\n")
    await realGit(checkout, ["add", "widget.txt"])
    await realGit(checkout, ["commit", "-m", "feat: reviewed widget"])
    const reviewed = (await realGit(checkout, ["rev-parse", "HEAD"])).stdout

    await realGit(checkout, ["checkout", "main"])
    await realGit(checkout, ["merge", "--no-ff", "feature/parent", "-m", "merge parent"])
    const main = (await realGit(checkout, ["rev-parse", "HEAD"])).stdout
    await realGit(checkout, ["checkout", "-b", "restacked/widget", main])
    await writeFile(join(checkout, "widget.txt"), "reviewed\n")
    await realGit(checkout, ["add", "widget.txt"])
    await realGit(checkout, ["commit", "-m", "feat: restacked widget"])
    const restacked = (await realGit(checkout, ["rev-parse", "HEAD"])).stdout

    expect((await realGit(checkout, ["rev-parse", `${reviewed}^{tree}`])).stdout).toBe(
      (await realGit(checkout, ["rev-parse", `${restacked}^{tree}`])).stdout,
    )
    expect(
      await realGit(checkout, ["merge-base", "--is-ancestor", parent, restacked]),
    ).toMatchObject({
      code: 0,
    })
    expect(await realGit(checkout, ["merge-base", "--is-ancestor", main, restacked])).toMatchObject(
      {
        code: 0,
      },
    )
    expect(await realGit(checkout, ["merge-base", "--is-ancestor", main, reviewed])).toMatchObject({
      code: 1,
    })

    await realGit(checkout, ["remote", "add", "github", "https://github.com/acme/widget.git"])
    await realGit(checkout, [
      "remote",
      "set-url",
      "--push",
      "github",
      "https://github.com/acme/widget.git",
    ])
    await realGit(checkout, ["push", bare, `${main}:refs/heads/main`])
    await realGit(checkout, ["push", bare, `${restacked}:refs/heads/feat/widget`])

    const pull = pullRequest({ headRefOid: restacked })
    const pushCalls: string[][] = []
    const command: HostCommand = async (directory, executable, args) => {
      if (executable === "gh" && args[0] === "pr" && args[1] === "list")
        return { code: 0, stdout: JSON.stringify([pull]), stderr: "" }
      if (executable === "gh" && args[0] === "pr" && args[1] === "view")
        return { code: 0, stdout: JSON.stringify(pull), stderr: "" }
      if (executable !== "git") return { code: 127, stdout: "", stderr: "unexpected executable" }
      const rewrittenArgs = [...args]
      if (args[0] === "ls-remote") rewrittenArgs[2] = bare
      if (args[0] === "push") {
        pushCalls.push(args)
        const separator = rewrittenArgs.indexOf("--")
        rewrittenArgs[separator + 1] = bare
      }
      return realGit(directory, rewrittenArgs)
    }
    const result = await publishReviewedCommit(
      {
        ...input,
        directory: checkout,
        reviewedCommit: reviewed,
        expectedRemoteHead: restacked,
        boundPullRequest: {
          id: "PR_kwDO123",
          number: 12,
          url: "https://github.com/acme/widget/pull/12",
        },
      },
      command,
    )

    expect(result.remoteHead).toBe(restacked)
    expect(result.pullRequest.headRefOid).toBe(restacked)
    expect(pushCalls).toEqual([])
    expect(
      (await realGit(checkout, ["ls-remote", bare, "refs/heads/feat/widget"])).stdout.split(
        /\s+/,
      )[0],
    ).toBe(restacked)
    await expect(
      publishReviewedCommit(
        {
          ...input,
          directory: checkout,
          reviewedCommit: reviewed,
          expectedRemoteHead: restacked,
        },
        command,
      ),
    ).rejects.toThrow("Refresh the target base")
    expect(pushCalls).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
