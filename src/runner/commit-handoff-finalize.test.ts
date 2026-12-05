import { afterAll, expect, test } from "bun:test"
import { commitFile, fixtureRepo, cleanupFixtureRepos } from "./change-identity-fixture.ts"
import { git } from "./artifacts.ts"
import { finalizeCommit } from "./commit-handoff-finalize.ts"
import { validateConventionalCommitMessage } from "./commit-message.ts"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

test("finalization creates an idempotent commit from the checked tree without changing source files", async () => {
  const root = fixtureRepo()
  const source = commitFile(root, "source.txt", "before\n", "chore(test): seed")
  const checked = commitFile(
    root,
    "source.txt",
    "checked\n",
    "chore(test): private checked candidate",
  )
  writeFileSync(join(root, "unapproved.txt"), "leave me\n")
  const dirty = git(root, ["status", "--porcelain=v1"])
  const first = await finalizeCommit({
    directory: root,
    handoffID: "handoff-1",
    sourceParent: source,
    checkedCommit: checked,
    message: "feat(test): publish checked work",
  })
  expect(first.commit).not.toBe(checked)
  expect(git(root, ["rev-parse", "HEAD"])).toBe(checked)
  expect(git(root, ["status", "--porcelain=v1"])).toBe(dirty)
  expect(git(root, ["show", "-s", "--format=%P %s", first.commit])).toContain(
    `${source} feat(test): publish checked work`,
  )
  const second = await finalizeCommit({
    directory: root,
    handoffID: "handoff-1",
    sourceParent: source,
    checkedCommit: checked,
    message: "feat(test): different retry message",
  })
  expect(second).toEqual(first)
})

test("finalization validates conventional messages and reuses a clean parent, including root", async () => {
  expect(validateConventionalCommitMessage("fix(runner): keep the candidate")).toBe(
    "fix(runner): keep the candidate\n",
  )
  expect(() => validateConventionalCommitMessage("keep candidate")).toThrow("Conventional Commits")
  const root = fixtureRepo()
  const source = commitFile(root, "source.txt", "before\n", "chore(test): seed")
  const clean = await finalizeCommit({
    directory: root,
    handoffID: "handoff-2",
    sourceParent: source,
    checkedCommit: source,
    message: "fix(test): no change",
  })
  expect(git(root, ["rev-parse", clean.ref])).toBe(source)
  await expect(
    finalizeCommit({
      directory: root,
      handoffID: "handoff-2",
      sourceParent: source,
      checkedCommit: source,
      message: "fix(test): no change",
    }),
  ).resolves.toMatchObject({ commit: source, ref: clean.ref })
})

test("concurrent finalizers converge on one CAS winner and reject an invalid winner", async () => {
  const root = fixtureRepo()
  const source = commitFile(root, "source.txt", "before\n", "chore(test): seed")
  const checked = commitFile(root, "source.txt", "checked\n", "chore(test): candidate")
  const [left, right] = await Promise.all([
    finalizeCommit({
      directory: root,
      handoffID: "handoff-race",
      sourceParent: source,
      checkedCommit: checked,
      message: "fix(test): first winner",
    }),
    finalizeCommit({
      directory: root,
      handoffID: "handoff-race",
      sourceParent: source,
      checkedCommit: checked,
      message: "fix(test): second winner",
    }),
  ])
  expect(left).toEqual(right)
  expect(git(root, ["rev-parse", left.ref])).toBe(left.commit)
  const unrelated = commitFile(root, "source.txt", "unrelated\n", "chore(test): unrelated")
  await expect(
    finalizeCommit({
      directory: root,
      handoffID: "handoff-race",
      sourceParent: unrelated,
      checkedCommit: checked,
      message: "fix(test): replay",
    }),
  ).rejects.toThrow("does not match")
})

afterAll(() => cleanupFixtureRepos())
