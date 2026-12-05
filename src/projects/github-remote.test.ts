import { expect, test } from "bun:test"
import { githubRepositoryFromRemote } from "./github-remote.ts"

test("GitHub remote parsing preserves an enterprise HTTPS port and underscore host", () => {
  expect(githubRepositoryFromRemote("https://ghe_host.example:8443/org/repo.git")).toBe(
    "ghe_host.example:8443/org/repo",
  )
})

test("GitHub remote parsing keeps SSH host text for explicit canonical-host guidance", () => {
  const remote = "git@github-work:org/repo.git"
  expect(githubRepositoryFromRemote(remote)).toBe("github-work/org/repo")
})

test("GitHub remote parsing rejects URL query and fragment data", () => {
  expect(githubRepositoryFromRemote("https://github.com/org/repo.git?ref=main")).toBeUndefined()
  expect(githubRepositoryFromRemote("https://github.com/org/repo.git#readme")).toBeUndefined()
})
