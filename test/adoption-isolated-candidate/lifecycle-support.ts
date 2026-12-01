import { expect } from "bun:test"
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { git } from "../../src/runner/artifacts.ts"
import { verificationActivitiesForDatabase } from "../../src/runner/verification-activities.ts"
import type { TestFixture } from "./runner-fixture.ts"

export async function waitForAdoptionCondition(
  f: TestFixture,
  adoptionID: string,
  description: string,
  complete: () => boolean,
  awaitOwnedCheck = false,
) {
  // A diagnostic bound, not a budget: the loop returns as soon as `complete()` holds. A 1.2 s bound
  // and a 1 s task-check timeout failed the plan (check exit 1) when the machine was loaded.
  const deadline = Date.now() + 60_000
  let ticks = 0
  let maxTickMs = 0
  let activityWaits = 0
  let activityWaitMs = 0
  while (true) {
    if (complete()) return
    const tickStarted = Date.now()
    await f.runtime.tick()
    ticks++
    maxTickMs = Math.max(maxTickMs, Date.now() - tickStarted)
    if (complete()) return
    if (awaitOwnedCheck) {
      const active = verificationActivitiesForDatabase(f.repository.path).find(
        (activity) => activity.state === "running" && activity.metadata.adoptionID === adoptionID,
      )
      if (active) {
        const waitStarted = Date.now()
        await active.settled
        activityWaits++
        activityWaitMs += Date.now() - waitStarted
        if (complete()) return
        // Settle a launched check first, then reconcile its durable receipt
        // before considering any diagnostic deadline.
        const reconcileStarted = Date.now()
        await f.runtime.tick()
        ticks++
        maxTickMs = Math.max(maxTickMs, Date.now() - reconcileStarted)
        if (complete()) return
        continue
      }
    }
    if (Date.now() >= deadline) break
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  if (complete()) return
  throw new Error(
    `${description} did not settle: ${JSON.stringify({
      plan: { state: f.store.plan(f.planID)?.state, reason: f.store.plan(f.planID)?.reason },
      adoption: {
        state: f.store.adoption(adoptionID)?.state,
        reason: f.store.adoption(adoptionID)?.reason,
        taskWorkspace: f.store.adoption(adoptionID)?.task_workspace,
        combinedWorkspace: f.store.adoption(adoptionID)?.combined_workspace,
      },
      checks: f.store.adoptionChecks(adoptionID).map((check) => {
        let receipt: Record<string, unknown> | undefined
        try {
          const value = check.receipt
            ? JSON.parse(check.receipt)
            : existsSync(check.receipt_path)
              ? JSON.parse(readFileSync(check.receipt_path, "utf8"))
              : undefined
          if (value && typeof value === "object") receipt = value as Record<string, unknown>
        } catch {
          receipt = undefined
        }
        return {
          phase: check.phase,
          state: check.state,
          receipt: receipt
            ? {
                exitCode: receipt.exitCode,
                timedOut: receipt.timedOut,
                stdout: receipt.stdout,
                stderr: receipt.stderr,
              }
            : false,
        }
      }),
      activities: verificationActivitiesForDatabase(f.repository.path).map((activity) => ({
        state: activity.state,
        metadata: activity.metadata,
        error: activity.error instanceof Error ? activity.error.message : activity.error,
      })),
      ticks,
      maxTickMs,
      activityWaits,
      activityWaitMs,
    })}`,
  )
}

export async function waitForAdoptionState(f: TestFixture, adoptionID: string, state: string) {
  const complete = () => {
    if (f.store.adoption(adoptionID)?.state !== state) return false
    const plan = f.store.plan(f.planID)
    if (state === "accepted" || state === "cancelled") return plan?.state === state
    return true
  }
  const wait = () =>
    waitForAdoptionCondition(f, adoptionID, `adoption state ${state}`, complete, true)
  await wait()
  if (state === "held") return
  // Activity settlement can schedule a tick immediately before its waiter sees
  // the intermediate state; drain that queued tick before a test mutates inputs.
  await f.runtime.tick()
  if (!complete()) await wait()
}

export async function strand(f: TestFixture) {
  await f.runtime.command({ requestID: "run-plan", planID: f.planID, action: "run" }, "owner")
  const expectedNodeState = f.initialValue === "bad" ? "failed" : "accepted"
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    await f.runtime.tick()
    const active = verificationActivitiesForDatabase(f.repository.path).filter(
      (activity) => activity.state === "running",
    )
    await Promise.all(active.map((activity) => activity.settled))
    const node = f.store.nodes(f.planID)[0]
    if (
      f.store.plan(f.planID)?.state === "blocked" &&
      node?.state === expectedNodeState &&
      active.length === 0
    )
      break
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  const node = f.store.nodes(f.planID)[0]!
  const attempt = f.store.attempts(f.planID)[0]!
  expect(f.store.plan(f.planID)?.state).toBe("blocked")
  expect(node.state).toBe(expectedNodeState)
  expect(
    f.instructionWrites.some(({ text }) =>
      text.includes('Authorized cumulative write scope: ["result.txt"]'),
    ),
  ).toBe(true)
  expect(attempt.artifact).toBe(node.artifact)
  return { node, attempt }
}

export async function isolatedCandidate(f: TestFixture, oldArtifact: string) {
  git(f.root, ["merge", "--ff-only", oldArtifact])
  f.store.record(f.planID, null, "INTEGRATION_RECORDED", {
    artifact: oldArtifact,
    branch: "main",
    head: oldArtifact,
    reason: "The original task artifact was reviewed",
  })
  writeFileSync(join(f.root, "reviewed-main.txt"), "unrelated reviewed main work\n")
  git(f.root, ["add", "reviewed-main.txt"])
  git(f.root, [
    "-c",
    "user.name=reviewer",
    "-c",
    "user.email=reviewer@example.invalid",
    "commit",
    "-m",
    "Reviewed independent main work",
  ])
  const reviewedMain = git(f.root, ["rev-parse", "HEAD"])
  f.store.record(f.planID, null, "INTEGRATION_RECORDED", {
    artifact: reviewedMain,
    branch: "main",
    head: reviewedMain,
    reason: "Independent main work was reviewed",
  })

  git(f.root, ["switch", "-c", "home-work", reviewedMain])
  const proposed = join(`${realpathSync(f.root)}.worktrees`, "reviewed-main-candidate")
  const directory = await f.host.worktree({ directory: proposed, base: reviewedMain })
  git(directory, ["switch", "main"])
  writeFileSync(join(directory, "result.txt"), "good\n")
  git(directory, ["add", "result.txt"])
  git(directory, [
    "-c",
    "user.name=reviewer",
    "-c",
    "user.email=reviewer@example.invalid",
    "commit",
    "-m",
    "Reviewed descendant fix",
  ])
  const commit = git(directory, ["rev-parse", "HEAD"])
  git(f.root, ["merge", "--ff-only", commit])
  writeFileSync(join(f.root, "home-committed.txt"), "home-only commit\n")
  git(f.root, ["add", "home-committed.txt"])
  git(f.root, [
    "-c",
    "user.name=home",
    "-c",
    "user.email=home@example.invalid",
    "commit",
    "-m",
    "Home work",
  ])
  return { directory, commit, reviewedMain }
}

export function workingFileBytes(directory: string): Array<[string, string]> {
  const paths = git(directory, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
    .split("\0")
    .filter(Boolean)
    .sort()
  return paths.map((path) => [path, readFileSync(join(directory, path)).toString("base64")])
}

export function mutateIsolatedCandidate(
  input: { directory: string },
  mutation: "commit" | "tree" | "index" | "branch" | "dirty" | "foreign",
) {
  if (mutation === "commit") {
    git(input.directory, [
      "-c",
      "user.name=reviewer",
      "-c",
      "user.email=reviewer@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "Candidate commit drift",
    ])
  } else if (mutation === "tree") {
    writeFileSync(join(input.directory, "candidate-tree-change.txt"), "changed\n")
    git(input.directory, ["add", "candidate-tree-change.txt"])
    git(input.directory, [
      "-c",
      "user.name=reviewer",
      "-c",
      "user.email=reviewer@example.invalid",
      "commit",
      "-m",
      "Candidate tree drift",
    ])
  } else if (mutation === "index") {
    writeFileSync(join(input.directory, "candidate-index-change.txt"), "staged\n")
    git(input.directory, ["add", "candidate-index-change.txt"])
  } else if (mutation === "branch") {
    git(input.directory, ["switch", "-c", "replacement-candidate"])
  } else if (mutation === "dirty")
    writeFileSync(join(input.directory, "candidate-untracked-change.txt"), "dirty\n")
  else {
    rmSync(input.directory, { recursive: true, force: true })
    mkdirSync(input.directory, { recursive: true })
    git(input.directory, ["init", "--initial-branch=main"])
    git(input.directory, ["config", "user.name", "foreign"])
    git(input.directory, ["config", "user.email", "foreign@example.invalid"])
    writeFileSync(join(input.directory, "foreign.txt"), "foreign\n")
    git(input.directory, ["add", "foreign.txt"])
    git(input.directory, ["commit", "-m", "Foreign checkout"])
  }
}

export function adoptionCommand(
  f: TestFixture,
  attemptID: string,
  oldArtifact: string,
  candidate: string,
) {
  return {
    requestID: "adopt-reviewed-descendant",
    planID: f.planID,
    action: "adopt-descendant",
    taskID: f.task.id,
    attemptID,
    artifact: oldArtifact,
    descendantCommit: candidate,
    targetBranch: "main",
    reason: "Reviewed and landed the correction on main",
  }
}
