import { afterAll, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { cleanupFixtureRepos, commitFile, fixtureRepo } from "./change-identity-fixture.ts"
import {
  CommitSelectionError,
  inspectCommitSelection,
  inspectSelectionCurrent,
  selectionStillCurrent,
  snapshotSelectedCommit,
} from "./commit-selection.ts"
import { git } from "./artifacts.ts"

test("selected snapshot commits only the chosen work and preserves the checkout", async () => {
  const root = fixtureRepo()
  const base = commitFile(root, "tracked.txt", "base\n", "chore(test): seed repository")
  writeFileSync(join(root, "tracked.txt"), "selected\n")
  writeFileSync(join(root, "later.txt"), "later\n")
  git(root, ["add", "later.txt"])
  const before = git(root, ["status", "--porcelain=v1"])

  const inspection = await inspectCommitSelection({
    directory: root,
    commitPaths: ["tracked.txt"],
    leaveUncommittedPaths: ["later.txt"],
  })
  expect(inspection).toMatchObject({
    parent: base,
    changedPaths: ["later.txt", "tracked.txt"],
    commitPaths: ["tracked.txt"],
    leaveUncommittedPaths: ["later.txt"],
    unaccountedPaths: [],
  })
  const selected = await snapshotSelectedCommit({
    directory: root,
    commitPaths: ["tracked.txt"],
    leaveUncommittedPaths: ["later.txt"],
    commitMessage: "feat(test): select one candidate",
  })
  expect(selected.status).toBe("committed")
  expect(git(root, ["status", "--porcelain=v1"])).toBe(before)
  expect(git(root, ["show", `${selected.commit}:tracked.txt`])).toBe("selected")
  expect(() => git(root, ["show", `${selected.commit}:later.txt`])).toThrow()
  expect(git(root, ["rev-parse", "HEAD"])).toBe(base)
  expect(await inspectSelectionCurrent(root, selected)).toMatchObject({
    current: true,
    parentUnchanged: true,
    selectedChanged: false,
    unaccountedPaths: [],
  })
  expect(
    await selectionStillCurrent(root, {
      parent: selected.parent,
      commit: selected.commit,
      leaveUncommittedPaths: ["later.txt"],
    }),
  ).toBe(true)
  writeFileSync(join(root, "tracked.txt"), "changed after checks\n")
  const drift = await inspectSelectionCurrent(root, selected)
  expect(drift).toMatchObject({ current: false, selectedChanged: true, unaccountedPaths: [] })
  writeFileSync(join(root, "tracked.txt"), "selected\n")
})

test("selection rejects an unaccounted path and invalid commit messages", async () => {
  const root = fixtureRepo()
  commitFile(root, "tracked.txt", "base\n", "chore(test): seed repository")
  writeFileSync(join(root, "tracked.txt"), "changed\n")
  writeFileSync(join(root, "other.txt"), "other\n")
  let missing: unknown
  try {
    await snapshotSelectedCommit({
      directory: root,
      commitPaths: ["tracked.txt"],
      commitMessage: "feat(test): missing attestation",
    })
  } catch (error) {
    missing = error
  }
  expect(missing).toBeInstanceOf(CommitSelectionError)
  expect(String(missing)).toContain("other.txt")
  const selected = await snapshotSelectedCommit({
    directory: root,
    commitPaths: ["tracked.txt"],
    leaveUncommittedPaths: ["other.txt"],
    commitMessage: "feat(test): resolve selection",
  })
  expect(selected.status).toBe("committed")
  await expect(
    snapshotSelectedCommit({
      directory: root,
      commitPaths: ["tracked.txt", "other.txt"],
      commitMessage: "not conventional",
    }),
  ).rejects.toBeInstanceOf(CommitSelectionError)
})

test("mixed staged and unstaged edits require an explicit worktree policy", async () => {
  const root = fixtureRepo()
  commitFile(root, "tracked.txt", "base\n", "chore(test): seed repository")
  writeFileSync(join(root, "tracked.txt"), "staged\n")
  git(root, ["add", "tracked.txt"])
  writeFileSync(join(root, "tracked.txt"), "unstaged\n")
  await expect(
    snapshotSelectedCommit({
      directory: root,
      commitPaths: ["tracked.txt"],
      commitMessage: "feat(test): reject mixed edits",
    }),
  ).rejects.toThrow("staged and unstaged")
  const selected = await snapshotSelectedCommit({
    directory: root,
    commitPaths: ["tracked.txt"],
    leaveUncommittedPaths: [],
    stagingPolicy: "worktree",
    commitMessage: "feat(test): select worktree edits",
  })
  expect(git(root, ["show", `${selected.commit}:tracked.txt`])).toBe("unstaged")
})

test("a clean committed checkout reuses its exact parent without an empty commit", async () => {
  const root = fixtureRepo()
  const base = commitFile(root, "tracked.txt", "base\n", "chore(test): seed repository")
  const selected = await snapshotSelectedCommit({
    directory: root,
    commitMessage: "feat(test): unused because clean",
  })
  expect(selected).toMatchObject({ status: "clean", commit: base, parent: base })
})

test("a selected untracked file remains current against its private snapshot", async () => {
  const root = fixtureRepo()
  commitFile(root, "tracked.txt", "base\n", "chore(test): seed repository")
  writeFileSync(join(root, "new file.txt"), "selected\n")
  const selected = await snapshotSelectedCommit({
    directory: root,
    commitPaths: ["new file.txt"],
    leaveUncommittedPaths: [],
    commitMessage: "feat(test): include untracked file",
  })
  expect(await selectionStillCurrent(root, selected)).toBe(true)
})

afterAll(() => {
  cleanupFixtureRepos()
})
