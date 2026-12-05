import { expect, test } from "bun:test"
import { inspectHostCapabilities } from "./host-capability.ts"

type Result = { code: number; stdout: string; stderr: string; timedOut?: boolean }
type FixtureOptions = {
  remoteName?: string
  fetchURL?: string
  pushURL?: string
  permission?: string
  ghVersion?: Result
  auth?: Result
  stack?: Result
}

function commandFixture(options: FixtureOptions = {}) {
  const calls: string[][] = []
  const fetchURL = options.fetchURL ?? "https://github.com/owner/repo.git"
  const pushURL = options.pushURL ?? fetchURL
  const run = async (_directory: string, command: string, args: string[]): Promise<Result> => {
    calls.push([command, ...args])
    if (command === "git" && args[0] === "--version")
      return { code: 0, stdout: "git version 2", stderr: "" }
    if (command === "git" && args[0] === "remote" && args[1] === "get-url")
      return { code: 0, stdout: args.includes("--push") ? pushURL : fetchURL, stderr: "" }
    if (command === "git" && args[0] === "remote")
      return { code: 0, stdout: options.remoteName ?? "origin", stderr: "" }
    if (command === "gh" && args[0] === "--version")
      return options.ghVersion ?? { code: 0, stdout: "gh version 2", stderr: "" }
    if (command === "gh" && args[0] === "auth")
      return options.auth ?? { code: 0, stdout: "Logged in", stderr: "" }
    if (command === "gh" && args[0] === "stack")
      return options.stack ?? { code: 0, stdout: "gh stack 0.1", stderr: "" }
    return {
      code: 0,
      stdout: JSON.stringify({
        url: fetchURL,
        viewerPermission: options.permission ?? "WRITE",
      }),
      stderr: "",
    }
  }
  return { calls, run }
}

test("host doctor distinguishes ready GitHub delivery from a local-only host", async () => {
  const fixture = commandFixture()
  const result = await inspectHostCapabilities("/project", fixture.run)
  expect(result).toMatchObject({ repository: "github.com/owner/repo", localOnly: false })
  expect(result.repositoryRead.status).toBe("ready")
  expect(result.repositoryWrite.status).toBe("ready")
  expect(
    fixture.calls.some((call) => call[0] === "gh" && call[1] === "repo" && call.includes("view")),
  ).toBe(true)
})

test("host doctor keeps local work eligible when gh is unavailable", async () => {
  const fixture = commandFixture({
    ghVersion: { code: 127, stdout: "", stderr: "gh: command not found" },
  })
  const result = await inspectHostCapabilities("/project", fixture.run)
  expect(result).toMatchObject({
    repository: "github.com/owner/repo",
    localOnly: true,
    retryable: true,
  })
  expect(result.gh.status).toBe("missing")
  expect(result.repositoryRead).toMatchObject({ status: "unavailable", checked: false })
})

test("host doctor keeps repository probes unchecked when authentication fails", async () => {
  const fixture = commandFixture({
    auth: { code: 1, stdout: "", stderr: "not logged in" },
  })
  const result = await inspectHostCapabilities("/project", fixture.run)
  expect(result.authentication.status).toBe("unauthorized")
  expect(result.repositoryRead).toMatchObject({ status: "unavailable", checked: false })
  expect(result.repositoryWrite).toMatchObject({ status: "unavailable", checked: false })
  expect(result.stack.status).toBe("ready")
})

test("host doctor does not fall back when an explicitly selected remote is absent", async () => {
  const fixture = commandFixture({ remoteName: "origin" })
  const result = await inspectHostCapabilities("/project", { remote: "github" }, fixture.run)
  expect(result.remote).toBeNull()
  expect(result.repository).toBeNull()
  expect(result.repositoryRead).toMatchObject({ status: "unavailable", checked: false })
  expect(fixture.calls.some((call) => call[0] === "gh" && call[1] === "auth")).toBe(false)
})

test("host doctor reports read-only GitHub access independently of authentication", async () => {
  const fixture = commandFixture({ permission: "READ" })
  const result = await inspectHostCapabilities("/project", fixture.run)
  expect(result.authentication.status).toBe("ready")
  expect(result.repositoryRead.status).toBe("ready")
  expect(result.repositoryWrite.status).toBe("read-only")
  expect(result.localOnly).toBe(true)
})

test("host doctor treats TRIAGE as read-only and never grants publish access", async () => {
  const fixture = commandFixture({ permission: "TRIAGE" })
  const result = await inspectHostCapabilities("/project", fixture.run)
  expect(result.repositoryRead.status).toBe("ready")
  expect(result.repositoryWrite.status).toBe("read-only")
  expect(result.localOnly).toBe(true)
})

test("host doctor rejects a push destination that differs from the selected fetch repository", async () => {
  const fixture = commandFixture({
    fetchURL: "git@github.com:upstream/repo.git",
    pushURL: "git@github.com:owner/fork.git",
  })
  const result = await inspectHostCapabilities("/project", fixture.run)
  expect(result.repository).toBe("github.com/upstream/repo")
  expect(result.remotePush).toBe("github.com/owner/fork")
  expect(result.repositoryRead.status).toBe("ready")
  expect(result.repositoryWrite.status).toBe("unavailable")
  expect(result.localOnly).toBe(true)
})

test("host doctor keeps ordinary publication ready when the optional stack extension is missing", async () => {
  const fixture = commandFixture({
    stack: { code: 127, stdout: "", stderr: "unknown command stack" },
  })
  const result = await inspectHostCapabilities("/project", fixture.run)
  expect(result.repositoryWrite.status).toBe("ready")
  expect(result.stack.status).toBe("missing")
  expect(result.localOnly).toBe(false)
  expect(result.retryable).toBe(false)
})

test("host doctor distinguishes a timed out executable from a missing one", async () => {
  const fixture = commandFixture({
    ghVersion: { code: 124, stdout: "", stderr: "timed out", timedOut: true },
  })
  const result = await inspectHostCapabilities("/project", fixture.run)
  expect(result.gh.status).toBe("timeout")
  expect(result.gh.detail).toContain("timed out")
  expect(result.repositoryRead).toMatchObject({ status: "unavailable", checked: false })
  expect(result.stack).toMatchObject({ status: "unavailable", checked: false })
})
