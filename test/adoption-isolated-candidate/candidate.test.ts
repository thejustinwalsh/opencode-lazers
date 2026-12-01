import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { git } from "../../src/runner/artifacts.ts"
import { observeAdoptionCandidate } from "../../src/runner/adoption/candidate.ts"
import { IntegrationReviewParticipantSchema } from "../../src/runner/integration-review/contract.ts"

type CandidateFixture = {
  root: string
  parent: string
  candidateParent: string
  attempt: string
  candidate: string
  oldArtifact: string
  commit: string
  tree: string
  index: string
  nativeWorktrees: string[]
}

const fixtures: CandidateFixture[] = []
afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    for (const directory of [fixture.candidate, fixture.attempt])
      try {
        git(fixture.root, ["worktree", "remove", "--force", directory])
      } catch {
        // The checkout may have been deliberately replaced by a foreign repository.
      }
    if (fixture.candidateParent !== fixture.parent)
      rmSync(fixture.candidateParent, { recursive: true, force: true })
    rmSync(fixture.parent, { recursive: true, force: true })
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

function fixture(outsideCanonicalParent = false): CandidateFixture {
  const root = mkdtempSync(join(tmpdir(), "lazers-adoption-candidate-"))
  const parent = `${realpathSync(root)}.worktrees`
  mkdirSync(parent, { recursive: true })
  const candidateParent = outsideCanonicalParent
    ? mkdtempSync(join(tmpdir(), "lazers-native-candidate-"))
    : parent
  git(root, ["init", "--initial-branch=main"])
  git(root, ["config", "user.name", "candidate-test"])
  git(root, ["config", "user.email", "candidate@example.invalid"])
  writeFileSync(join(root, "seed.txt"), "baseline\n")
  git(root, ["add", "seed.txt"])
  git(root, ["commit", "-m", "base"])
  const oldArtifact = git(root, ["rev-parse", "HEAD"])
  const attempt = join(parent, "attempt")
  const candidate = join(candidateParent, "candidate")
  git(root, ["worktree", "add", "--detach", attempt, oldArtifact])
  git(root, ["worktree", "add", "--detach", candidate, oldArtifact])
  git(candidate, ["switch", "-c", "reviewed"])
  writeFileSync(join(candidate, "reviewed.txt"), "candidate\n")
  git(candidate, ["add", "reviewed.txt"])
  git(candidate, ["commit", "-m", "reviewed descendant"])
  const commit = git(candidate, ["rev-parse", "HEAD"])
  const tree = git(candidate, ["rev-parse", "HEAD^{tree}"])
  const state = {
    root,
    parent,
    candidateParent,
    attempt,
    candidate,
    oldArtifact,
    commit,
    tree,
    index: git(candidate, ["write-tree"]),
    nativeWorktrees: [root, attempt, candidate],
  }
  fixtures.push(state)
  return state
}

function observe(input: CandidateFixture, nativeWorktrees = input.nativeWorktrees) {
  return observeAdoptionCandidate({
    directory: input.candidate,
    projectDirectory: input.root,
    planWorkspace: input.root,
    attemptWorkspace: input.attempt,
    targetBranch: "reviewed",
    descendantCommit: input.commit,
    expectedTree: input.tree,
    expectedIndex: input.index,
    nativeWorktrees,
  })
}

test("captures a registered same-repository isolated checkout with an exact clean binding", async () => {
  const input = fixture()
  expect(await observe(input)).toEqual({
    directory: realpathSync(input.candidate),
    branch: "reviewed",
    commit: input.commit,
    tree: input.tree,
    index: input.index,
  })
})

test("accepts the registered native checkout path outside the reconstructed project worktree parent", async () => {
  const input = fixture(true)
  expect(input.candidateParent).not.toBe(input.parent)
  expect(await observe(input)).toMatchObject({
    directory: realpathSync(input.candidate),
    branch: "reviewed",
    commit: input.commit,
    tree: input.tree,
    index: input.index,
  })
})

test("an unregistered native candidate is refused", async () => {
  const input = fixture()
  await expect(
    observe(
      input,
      input.nativeWorktrees.filter((path) => path !== input.candidate),
    ),
  ).rejects.toThrow("not a registered native worktree")
})

test.each(["commit", "tree", "index", "branch", "dirty"] as const)(
  "candidate %s drift is rejected against the captured binding",
  async (mutation) => {
    const input = fixture()
    if (mutation === "commit") {
      git(input.candidate, [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "new commit",
      ])
    } else if (mutation === "tree") {
      writeFileSync(join(input.candidate, "tree-change.txt"), "changed\n")
      git(input.candidate, ["add", "tree-change.txt"])
      git(input.candidate, ["commit", "-m", "new tree"])
    } else if (mutation === "index") {
      writeFileSync(join(input.candidate, "index-change.txt"), "staged\n")
      git(input.candidate, ["add", "index-change.txt"])
    } else if (mutation === "branch") {
      git(input.candidate, ["switch", "-c", "replacement"])
    } else {
      writeFileSync(join(input.candidate, "untracked-change.txt"), "dirty\n")
    }
    await expect(observe(input)).rejects.toThrow()
  },
)

test("a registered checkout from a foreign repository is refused", async () => {
  const input = fixture()
  const foreign = join(input.parent, "foreign")
  mkdirSync(foreign)
  git(foreign, ["init", "--initial-branch=reviewed"])
  git(foreign, ["config", "user.name", "foreign"])
  git(foreign, ["config", "user.email", "foreign@example.invalid"])
  writeFileSync(join(foreign, "seed.txt"), "foreign\n")
  git(foreign, ["add", "seed.txt"])
  git(foreign, ["commit", "-m", "foreign"])
  await expect(
    observeAdoptionCandidate({
      directory: foreign,
      projectDirectory: input.root,
      planWorkspace: input.root,
      attemptWorkspace: input.attempt,
      targetBranch: "reviewed",
      descendantCommit: input.commit,
      nativeWorktrees: [...input.nativeWorktrees, foreign],
    }),
  ).rejects.toThrow("another Git repository")
})

test("managed-review candidate identity is optional only for legacy and otherwise complete", () => {
  const legacy = {
    taskID: crypto.randomUUID(),
    attemptID: null,
    artifact: "a".repeat(40),
    baseCommit: "b".repeat(40),
    adoptionQualification: {
      adoptionID: crypto.randomUUID(),
      inputFingerprint: "c".repeat(64),
      planRevision: 1,
      taskRevision: 1,
      originalAttemptID: crypto.randomUUID(),
      originalAttemptState: "failed",
      originalArtifact: "d".repeat(40),
      descendantCommit: "e".repeat(40),
      combinedArtifact: "f".repeat(40),
      taskCheckFingerprint: "1".repeat(64),
      combinedCheckFingerprint: "2".repeat(64),
    },
  }
  expect(IntegrationReviewParticipantSchema.parse(legacy)).toEqual(legacy)
  expect(
    IntegrationReviewParticipantSchema.safeParse({
      ...legacy,
      adoptionQualification: {
        ...legacy.adoptionQualification,
        candidateWorkspace: "/project.worktrees/candidate",
      },
    }).success,
  ).toBe(false)
})
