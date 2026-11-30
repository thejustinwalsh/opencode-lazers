import type { WorktreeCleanup } from "./worktree-cleanup.ts"
import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import {
  fixture,
  runPlan,
  drive,
  includeArtifact,
  acceptIntegrationReview,
  useRuntimeFixtureCleanup,
} from "./runtime.fixture.ts"

useRuntimeFixtureCleanup()
async function retainedPlan() {
  const clock = { now: Date.now() }
  const f = fixture({
    delayed: true,
    commit: true,
    independent: true,
    combinedCheckCommand: "true",
    now: () => clock.now,
    taskFiles: ["a", "b", "c"].map((name) => ({ name, path: `${name}.txt` })),
  })
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 2)
  for (const task of f.tasks.slice(0, 2))
    await f.runtime.command(
      { requestID: `cancel-${task.id}`, planID, taskID: task.id, action: "cancel" },
      "owner",
    )
  await drive(f.runtime, 3)
  f.completeWorker(f.store.attempts(planID).find((a) => a.task_id === f.tasks[2]!.id)!.session_id)
  await drive(f.runtime, 8)
  expect(f.store.plan(planID)?.state).toBe("accepted")
  const artifact = f.store.plan(planID)!.artifact!
  includeArtifact(f, artifact)
  await acceptIntegrationReview(f, { planID })
  return { f, planID, clock, artifact }
}

test("a later owned worktree's changed facts wake cleanup while the first is not due", async () => {
  const { f, planID, clock, artifact } = await retainedPlan()
  await f.runtime.command(
    {
      requestID: "land",
      planID,
      action: "integrated",
      artifact,
      targetBranch: "main",
      reason: "Land reviewed work",
    },
    "owner",
  )
  await drive(f.runtime, 4)
  const cleanup = Reflect.get(f.runtime, "worktreeCleanup") as WorktreeCleanup
  const facts = cleanup.cleanupFacts(planID)
  const retries = facts.retries
    .filter((r) => r.removalState !== "completed")
    .map((r) => ({
      ...r,
      removalFound: true,
      previousCheckedAt: clock.now,
      workspaceExists: existsSync(r.workspace),
      retryFacts: typeof r.previousFacts === "string" ? r.previousFacts : undefined,
      previousFacts: typeof r.previousFacts === "string" ? r.previousFacts : undefined,
    }))
  expect(retries.length).toBeGreaterThan(1)
  expect(await cleanup.worktreeCleanupFactsChanged({ ...facts, retries })).toBe(false)
  retries[retries.length - 1]!.retryFacts = "changed native observation"
  expect(await cleanup.worktreeCleanupFactsChanged({ ...facts, retries })).toBe(true)
})

test("a plan move during native cleanup does not strand failed removal effects", async () => {
  const { f, planID, artifact } = await retainedPlan()
  const original = f.host.worktrees.bind(f.host)
  let fired = false
  let inventoryReads = 0
  f.host.worktrees = async () => {
    inventoryReads++
    if (!fired) {
      fired = true
      await f.runtime.command(
        {
          requestID: "cancel-during-cleanup",
          planID,
          action: "cancel",
          reason: "Stop this cleanup turn",
        },
        "owner",
      )
      throw new Error("native inventory interrupted")
    }
    return original()
  }
  await f.runtime.command(
    {
      requestID: "land-before-move",
      planID,
      action: "integrated",
      artifact,
      targetBranch: "main",
      reason: "Land reviewed work",
    },
    "owner",
  )
  await drive(f.runtime, 8)
  expect(fired).toBe(true)
  expect(f.store.latestTransition(planID, null, "PLAN_CLEANUP_FAILED")).toBeUndefined()
  expect(f.store.plan(planID)?.state).toBe("cancelled")
  const baseline = inventoryReads
  await drive(f.runtime, 3)
  expect(inventoryReads).toBe(baseline)
  for (const a of f.store.attempts(planID).filter((a) => a.task_id !== f.tasks[2]!.id))
    expect(existsSync(a.workspace)).toBe(true)
})
