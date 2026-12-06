import { expect, test } from "bun:test"
import { $ } from "bun"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { observeGithub } from "./github-observation.ts"

test("a fork checkout watches the planned upstream and base through gh, across failed reads and a merge", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lazers-merge-observation-"))
  try {
    await $`git init --quiet ${dir}`
    await $`git -C ${dir} remote add origin git@example.org:me/fork.git`
    await $`git -C ${dir} remote add upstream git@example.org:team/project.git`
    const target = "example.org/team/project"
    const url = "https://" + target
    const base = "stack/parent"
    const head = "1".repeat(40)
    const repository: {
      url: string
      defaultBranchRef: { name: string }
      mergeCommitAllowed: boolean
      rebaseMergeAllowed: boolean
      squashMergeAllowed: boolean
      autoMergeAllowed: boolean | null
    } = {
      url,
      defaultBranchRef: { name: "trunk" },
      mergeCommitAllowed: true,
      rebaseMergeAllowed: false,
      squashMergeAllowed: true,
      autoMergeAllowed: true,
    }
    const pr = {
      number: 7,
      url: url + "/pull/7",
      baseRefName: base,
      headRefOid: head,
      headRefName: "feat/child",
      state: "OPEN",
      isDraft: false,
      reviewDecision: "APPROVED",
      mergeStateStatus: "CLEAN",
      mergedAt: null as string | null,
      mergeCommit: null,
    }
    const watch = { remote: "upstream", base, pr: 7, reviewedHead: head }
    let offline = false
    let reads = 0
    const read = async (_cwd: string, args: string[]) => {
      const fields = args.indexOf("--json")
      expect(fields).toBeGreaterThan(0)
      const command = args.slice(0, fields)
      if (command[0] === "repo") {
        expect(command).toEqual(["repo", "view", target])
        return repository
      }
      if (command[1] === "list") {
        expect(command).toEqual([
          "pr",
          "list",
          "--repo",
          target,
          "--state",
          "merged",
          "--base",
          base,
          "--limit",
          "3",
        ])
        return []
      }
      expect(command).toEqual(["pr", "view", "7", "--repo", target])
      reads++
      if (offline) throw new Error("GitHub unavailable")
      return pr
    }
    const observe = () => observeGithub(dir, watch, read)
    expect(await observeGithub(dir, { remote: "upstream", base }, read)).toMatchObject({
      base,
      examples: [],
    })
    const observeAutoMerge = async () => {
      const observed = await observeGithub(dir, { remote: "upstream", base }, read)
      if (!("repository" in observed)) throw new Error("GitHub repository facts were unavailable")
      return observed.repository.autoMergeAllowed
    }
    expect(await observeAutoMerge()).toBe(true)
    repository.autoMergeAllowed = false
    expect(await observeAutoMerge()).toBe(false)
    repository.autoMergeAllowed = null
    expect(await observeAutoMerge()).toBeNull()
    expect(await observe()).toMatchObject({ landing: "open" })
    offline = true
    expect(await observe()).toMatchObject({ status: "unavailable", stage: "pull request" })
    offline = false
    pr.state = "CLOSED"
    expect(await observe()).toMatchObject({ landing: "closed-unmerged" })
    pr.state = "MERGED"
    expect(await observe()).toMatchObject({ landing: "unconfirmed" })
    pr.mergedAt = "2026-12-03T18:04:21Z"
    pr.baseRefName = "trunk"
    expect(await observe()).toMatchObject({ landing: "reconcile" })
    pr.baseRefName = base
    pr.headRefOid = "2".repeat(40)
    expect(await observe()).toMatchObject({ landing: "reconcile" })
    pr.headRefOid = head
    expect(await observe()).toMatchObject({
      landing: "merged",
      pr: { number: 7, mergedAt: pr.mergedAt },
    })
    expect(reads).toBe(7)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
