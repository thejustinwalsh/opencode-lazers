import { expect, test } from "bun:test"
import { existsSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { recordCompletedReview } from "../integration-review/fixture.ts"
import { git } from "../../src/runner/artifacts.ts"
import { verificationActivitiesForDatabase } from "../../src/runner/verification-activities.ts"
import { fixture } from "./runner-fixture.ts"
import {
  adoptionCommand,
  isolatedCandidate,
  mutateIsolatedCandidate,
  strand,
  waitForAdoptionCondition,
  waitForAdoptionState,
  workingFileBytes,
} from "./lifecycle-support.ts"

test("isolated native candidate adoption preserves dirty home and lands its exact review identity", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const originalTask = f.repository.get(f.task.id)
  const originalAttempt = f.store.attempt(attempt.id)
  const originalWorker = structuredClone(f.sessions.get(attempt.session_id)!)
  const workerWorkspaceBefore = {
    head: git(attempt.workspace, ["rev-parse", "HEAD"]),
    status: git(attempt.workspace, ["status", "--porcelain", "--untracked-files=all"]),
    files: workingFileBytes(attempt.workspace),
  }
  const { directory, commit, reviewedMain } = await isolatedCandidate(f, node.artifact!)

  writeFileSync(join(f.root, "seed.txt"), "home tracked edit\n")
  writeFileSync(join(f.root, "home-untracked.txt"), "home untracked file\n")
  const homeBefore = {
    branch: git(f.root, ["branch", "--show-current"]),
    head: git(f.root, ["rev-parse", "HEAD"]),
    status: git(f.root, ["status", "--porcelain", "--untracked-files=all"]),
    files: workingFileBytes(f.root),
  }
  const candidateBefore = {
    workspace: realpathSync(directory),
    branch: git(directory, ["branch", "--show-current"]),
    commit: git(directory, ["rev-parse", "HEAD"]),
    tree: git(directory, ["rev-parse", "HEAD^{tree}"]),
    index: git(directory, ["write-tree"]),
  }
  const candidateFilesBefore = workingFileBytes(directory)
  const candidateStatusBefore = git(directory, ["status", "--porcelain", "--untracked-files=all"])
  expect(homeBefore.head).not.toBe(commit)
  expect(homeBefore.status).not.toBe("")
  expect(candidateBefore.commit).toBe(commit)
  expect(candidateBefore.branch).toBe("main")

  const requested = (await f.runtime.command(
    {
      ...adoptionCommand(f, attempt.id, node.artifact!, commit),
      candidateWorkspace: directory,
    },
    "owner",
  )) as {
    adoptionID: string
    candidate: { workspace: string; branch: string; commit: string; tree: string; index: string }
  }
  expect(requested.candidate).toEqual(candidateBefore)
  expect(requested.candidate).toMatchObject({
    branch: "main",
    commit,
  })
  const adoption = f.store.adoption(requested.adoptionID)!
  expect(adoption).toMatchObject({
    candidate_workspace: candidateBefore.workspace,
    candidate_index: candidateBefore.index,
    candidate_tree: candidateBefore.tree,
    reviewed_baseline: reviewedMain,
  })
  await waitForAdoptionState(f, requested.adoptionID, "accepted")

  expect(f.store.plan(f.planID)).toMatchObject({ state: "accepted", artifact: commit })
  expect(f.store.repository.get(f.task.id)).toEqual(originalTask)
  expect(f.store.attempt(attempt.id)).toEqual(originalAttempt)
  expect(f.sessions.get(attempt.session_id)).toEqual(originalWorker)
  expect(f.store.attempts(f.planID)).toHaveLength(1)
  expect(f.store.effectiveWriteScope(f.task.id)).toEqual(["result.txt"])
  expect(f.store.adoption(requested.adoptionID)).toMatchObject({
    candidate_workspace: candidateBefore.workspace,
    candidate_index: candidateBefore.index,
    descendant_commit: candidateBefore.commit,
    target_branch: candidateBefore.branch,
    candidate_tree: candidateBefore.tree,
  })
  expect(f.store.detail(f.planID).adoptions).toContainEqual(
    expect.objectContaining({
      candidate_workspace: candidateBefore.workspace,
      candidate_index: candidateBefore.index,
      candidate_tree: candidateBefore.tree,
      descendant_commit: candidateBefore.commit,
      target_branch: candidateBefore.branch,
    }),
  )
  expect({
    head: git(attempt.workspace, ["rev-parse", "HEAD"]),
    status: git(attempt.workspace, ["status", "--porcelain", "--untracked-files=all"]),
    files: workingFileBytes(attempt.workspace),
  }).toEqual(workerWorkspaceBefore)
  expect(await f.host.worktrees()).toContain(candidateBefore.workspace)
  expect({
    branch: git(directory, ["branch", "--show-current"]),
    commit: git(directory, ["rev-parse", "HEAD"]),
    tree: git(directory, ["rev-parse", "HEAD^{tree}"]),
    index: git(directory, ["write-tree"]),
    status: git(directory, ["status", "--porcelain", "--untracked-files=all"]),
    files: workingFileBytes(directory),
  }).toEqual({
    branch: candidateBefore.branch,
    commit: candidateBefore.commit,
    tree: candidateBefore.tree,
    index: candidateBefore.index,
    status: candidateStatusBefore,
    files: candidateFilesBefore,
  })
  expect({
    branch: git(f.root, ["branch", "--show-current"]),
    head: git(f.root, ["rev-parse", "HEAD"]),
    status: git(f.root, ["status", "--porcelain", "--untracked-files=all"]),
    files: workingFileBytes(f.root),
  }).toEqual(homeBefore)

  const review = await recordCompletedReview(f.store, {
    planID: f.planID,
    artifact: commit,
    targetBranch: "main",
    projectID: f.runtime.projectID,
  })
  const qualification = review.participants.find(
    (participant) => participant.taskID === f.task.id,
  )?.adoptionQualification
  expect(qualification).toMatchObject({
    candidateWorkspace: candidateBefore.workspace,
    candidateBranch: candidateBefore.branch,
    descendantCommit: candidateBefore.commit,
    candidateTree: candidateBefore.tree,
    candidateIndex: candidateBefore.index,
  })
  expect(review.state).toBe("reported")
  expect(f.store.plan(f.planID)?.state).toBe("accepted")
  expect(await f.host.worktrees()).toContain(candidateBefore.workspace)
  expect({
    branch: git(f.root, ["branch", "--show-current"]),
    head: git(f.root, ["rev-parse", "HEAD"]),
    status: git(f.root, ["status", "--porcelain", "--untracked-files=all"]),
    files: workingFileBytes(f.root),
  }).toEqual(homeBefore)

  // After review, the Architect can check out the reviewed branch in the plan home for
  // legacy landing. The candidate binding is historical, not a fresh checkout requirement.
  git(directory, ["switch", "--detach", commit])
  git(f.root, ["restore", "seed.txt"])
  unlinkSync(join(f.root, "home-untracked.txt"))
  git(f.root, ["switch", "main"])
  await f.runtime.command(
    {
      requestID: "land-isolated-candidate",
      planID: f.planID,
      action: "integrated",
      artifact: commit,
      targetBranch: "main",
      reason: "Land the reviewed isolated candidate",
    },
    "owner",
  )
  expect(f.store.latestTransition(f.planID, null, "INTEGRATION_RECORDED")).toMatchObject({
    integrationReviewID: review.id,
    auditorFinalCommit: commit,
    adoptionQualifications: [{ taskID: f.task.id, ...qualification }],
  })
  expect(await f.host.worktrees()).toContain(candidateBefore.workspace)
})

test.each(["commit", "tree", "index", "branch", "dirty", "foreign", "unregistered"] as const)(
  "a held task check cannot accept an isolated candidate after %s mutation",
  async (mutation) => {
    const f = fixture("failed-task")
    const { node, attempt } = await strand(f)
    const candidate = await isolatedCandidate(f, node.artifact!)
    const command = {
      ...adoptionCommand(f, attempt.id, node.artifact!, candidate.commit),
      candidateWorkspace: candidate.directory,
    }
    const originalWorktrees = f.host.worktrees.bind(f.host)
    const originalAdmissions = f.events.filter((event) => /^(create|prompt):/.test(event)).length
    const taskChecksBefore = existsSync(f.taskLog) ? readFileSync(f.taskLog, "utf8").length : 0
    writeFileSync(f.taskGate, "wait\n")
    const requested = (await f.runtime.command(command, "owner")) as { adoptionID: string }
    const tick = f.runtime.tick()
    for (let index = 0; index < 500 && !existsSync(f.taskStarted); index++) await Bun.sleep(10)
    expect(existsSync(f.taskStarted)).toBe(true)

    if (mutation === "unregistered")
      f.host.worktrees = async () =>
        (await originalWorktrees()).filter((path) => {
          try {
            return realpathSync(path) !== realpathSync(candidate.directory)
          } catch {
            return true
          }
        })
    else mutateIsolatedCandidate(candidate, mutation)

    writeFileSync(f.taskRelease, "go\n")
    await tick
    await waitForAdoptionState(f, requested.adoptionID, "held")
    f.host.worktrees = originalWorktrees
    await waitForAdoptionCondition(
      f,
      requested.adoptionID,
      "held candidate check settlement",
      () =>
        !verificationActivitiesForDatabase(f.repository.path).some(
          (activity) =>
            activity.state === "running" && activity.metadata.adoptionID === requested.adoptionID,
        ),
      true,
    )

    expect(f.store.adoption(requested.adoptionID)).toMatchObject({
      state: "held",
      candidate_workspace: realpathSync(candidate.directory),
      descendant_commit: candidate.commit,
    })
    expect(f.store.plan(f.planID)?.state).toBe("blocked")
    expect(f.store.nodes(f.planID)[0]?.state).toBe("failed")
    expect(f.store.attempts(f.planID)).toHaveLength(1)
    expect(["completed", "intended"]).toContain(
      f.store.adoptionChecks(requested.adoptionID, "task")[0]?.state ?? "",
    )
    expect(f.store.adoptionChecks(requested.adoptionID, "combined")).toHaveLength(0)
    expect(readFileSync(f.taskLog, "utf8")).toHaveLength(taskChecksBefore + 1)
    expect(existsSync(candidate.directory)).toBe(true)
    expect(await f.host.worktrees()).toContain(realpathSync(candidate.directory))
    expect(f.events).not.toContain(`remove:${realpathSync(candidate.directory)}`)
    expect(f.events.filter((event) => /^(create|prompt):/.test(event))).toHaveLength(
      originalAdmissions,
    )
  },
  15_000,
)

test("restart from a prepared bound candidate preserves its identity without replaying worker work", async () => {
  const f = fixture("failed-task", undefined, { manualTicks: true })
  const { node, attempt } = await strand(f)
  const candidate = await isolatedCandidate(f, node.artifact!)
  const homeBefore = {
    branch: git(f.root, ["branch", "--show-current"]),
    head: git(f.root, ["rev-parse", "HEAD"]),
    files: workingFileBytes(f.root),
  }
  const admissionsBefore = f.events.filter((event) => /^(create|prompt):/.test(event)).length
  const taskChecksBefore = existsSync(f.taskLog) ? readFileSync(f.taskLog, "utf8").length : 0
  const combinedChecksBefore = existsSync(f.graphLog) ? readFileSync(f.graphLog, "utf8").length : 0
  const requested = (await f.runtime.command(
    {
      ...adoptionCommand(f, attempt.id, node.artifact!, candidate.commit),
      candidateWorkspace: candidate.directory,
    },
    "owner",
  )) as { adoptionID: string }
  const beforeRestart = f.store.adoption(requested.adoptionID)!
  expect(beforeRestart.state).toBe("pending")

  await f.reopen()
  await waitForAdoptionState(f, requested.adoptionID, "accepted")

  expect(f.store.adoption(requested.adoptionID)).toMatchObject({
    state: "accepted",
    candidate_workspace: realpathSync(candidate.directory),
    candidate_index: git(candidate.directory, ["write-tree"]),
    candidate_tree: git(candidate.directory, ["rev-parse", "HEAD^{tree}"]),
    descendant_commit: candidate.commit,
    target_branch: "main",
    input_fingerprint: beforeRestart.input_fingerprint,
  })
  expect(f.store.attempts(f.planID)).toHaveLength(1)
  expect(f.events.filter((event) => /^(create|prompt):/.test(event))).toHaveLength(admissionsBefore)
  expect(readFileSync(f.taskLog, "utf8")).toHaveLength(taskChecksBefore + 1)
  expect(readFileSync(f.graphLog, "utf8")).toHaveLength(combinedChecksBefore + 1)
  expect(await f.host.worktrees()).toContain(realpathSync(candidate.directory))
  expect({
    branch: git(f.root, ["branch", "--show-current"]),
    head: git(f.root, ["rev-parse", "HEAD"]),
    files: workingFileBytes(f.root),
  }).toEqual(homeBefore)
})
