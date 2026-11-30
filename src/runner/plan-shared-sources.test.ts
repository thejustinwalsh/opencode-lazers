import { expect, test } from "bun:test"
import { git } from "./artifacts.ts"
import {
  fixture,
  runPlan,
  drive,
  acceptIntegrationReview,
  useRuntimeFixtureCleanup,
} from "./runtime.fixture.ts"
import { IntegrationReviewStore } from "./integration-review/store.ts"

useRuntimeFixtureCleanup()

test("shared cancellation preserves commits, discloses their binding and includes them in Auditor review", async () => {
  const f = fixture({
    delayed: true,
    shared: true,
    independent: true,
    commit: true,
    taskFiles: [
      { name: "a", path: "a.txt" },
      { name: "b", path: "b.txt" },
    ],
    combinedCheckCommand: 'test "$(cat b.txt)" = "b"',
  })
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 2)
  const first = f.store.attempts(planID)[0]!
  await f.runtime.command(
    { requestID: "cancel-shared-a", planID, taskID: first.task_id, action: "cancel" },
    "owner",
  )
  await drive(f.runtime, 3)
  const survivor = f.store.attempts(planID).find((a) => a.task_id === f.tasks[1]!.id)!
  expect(survivor.state).toBe("running")
  f.completeWorker(survivor.session_id)
  await drive(f.runtime, 8)
  const artifact = f.store.plan(planID)!.artifact!
  expect(f.store.plan(planID)?.state).toBe("accepted")
  expect(git(f.root, ["show", `${artifact}:a.txt`])).toBe("a")
  expect(f.store.nodes(planID).map((n) => n.state)).toEqual(["cancelled", "accepted"])
  const accepted = f.store.latestTransition<{ cancelledSharedWork: unknown[] }>(
    planID,
    null,
    "PLAN_ACCEPTED",
  )!
  expect(accepted.cancelledSharedWork).toContainEqual({
    taskID: first.task_id,
    attemptID: first.id,
    workspace: f.root,
    startingCommit: first.base_commit,
  })
  await f.runtime.command(
    {
      requestID: "target",
      planID,
      action: "integration-target",
      targetBranch: "main",
      expectedTargetHead: artifact,
      targetBaseBranch: "main",
      targetBaseRevision: artifact,
      targetTaskIDs: [survivor.task_id],
      reason: "Review the full shared candidate",
    },
    "owner",
  )
  const original = f.host.promptIntegrationReview!.bind(f.host)
  let prompt = ""
  f.host.promptIntegrationReview = async (input) => {
    prompt = input.text
    await original(input)
  }
  const review = await acceptIntegrationReview(f, { planID })
  expect(prompt).toContain("Review the complete shared candidate")
  expect(prompt).toContain(first.task_id)
  expect(prompt).toContain("Cancellation is not a request to finish the cancelled task")
  const stored = new IntegrationReviewStore(f.repository).get(review.id)!
  expect(stored.baselineHead).toBe(f.base)
  expect(stored.participants.map((p) => p.taskID)).toEqual([survivor.task_id])
})
