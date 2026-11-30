import { expect, test } from "bun:test"
import { IntegrationReviewStore } from "./store.ts"
import {
  capacityLimit,
  drive,
  fixture,
  registeredIntegrationReview,
  runPlan,
  useRuntimeFixtureCleanup,
} from "../runtime.fixture.ts"
import { git } from "../artifacts.ts"

useRuntimeFixtureCleanup()

async function waitUntil(predicate: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  throw new Error("Timed out waiting for the integration-review capacity queue")
}

test("Auditor reviews share capacity and do not starve earlier unrelated eligible work", async () => {
  const f = fixture({
    delayed: true,
    commit: true,
    taskFiles: [{ name: "accepted", path: "accepted.txt" }],
  })
  await capacityLimit(f, 1)
  await runPlan(f)
  await f.runtime.tick()
  const acceptedAttempt = f.store.attempts(f.receipt.planID)[0]!
  f.completeWorker(acceptedAttempt.session_id)
  await drive(f.runtime)
  const acceptedPlan = f.store.plan(f.receipt.planID)!
  expect(acceptedPlan.state).toBe("accepted")
  git(f.root, ["merge", "--ff-only", acceptedPlan.artifact!])

  const busyTask = f.createTask("busy", "busy.txt")
  const busyReceipt = f.store.submit(
    f.inputFor([busyTask], { requestID: "capacity-busy-plan" }),
    "owner",
  )
  await runPlan(f, busyReceipt.planID, "capacity-busy-start")
  await f.runtime.tick()
  const busyAttempt = f.store.attempts(busyReceipt.planID)[0]!
  expect(f.store.attempts(busyReceipt.planID)[0]?.state).toBe("running")

  const eligibleTask = f.createTask("eligible", "eligible.txt")
  const eligibleReceipt = f.store.submit(
    f.inputFor([eligibleTask], { requestID: "capacity-eligible-plan" }),
    "owner",
  )
  await runPlan(f, eligibleReceipt.planID, "capacity-eligible-start")
  await f.runtime.tick()
  expect(f.store.attempts(eligibleReceipt.planID)).toHaveLength(0)

  const control = await registeredIntegrationReview(f.runtime)
  const targetHead = git(f.root, ["rev-parse", "--verify", "main^{commit}"])
  const staged = (await control.execute({
    requestID: "capacity-review-stage",
    action: "stage",
    planID: acceptedPlan.id,
    artifact: acceptedPlan.artifact!,
    targetBranch: "main",
    expectedTargetHead: targetHead,
    reason: "Stage the accepted candidate while the shared slot is occupied.",
  })) as { review: { id: string } }
  const reviewStore = new IntegrationReviewStore(f.repository)
  const startPromise = control.execute({
    requestID: "capacity-review-start",
    action: "start",
    reviewID: staged.review.id,
  })

  try {
    await waitUntil(() => reviewStore.get(staged.review.id)?.state === "queued")
    expect(await f.runtime.delegatedAgentCapacity.settings()).toMatchObject({
      limit: 1,
      active: 1,
      queued: 2,
    })
    expect(f.events.some((event) => event.startsWith("prompt-auditor:"))).toBe(false)

    f.completeWorker(busyAttempt.session_id)
    await f.runtime.tick()
    const eligibleAttempt = f.store.attempts(eligibleReceipt.planID)[0]!
    expect(eligibleAttempt.state).toBe("running")
    expect(reviewStore.get(staged.review.id)?.state).toBe("queued")
    expect(f.events.some((event) => event.startsWith("prompt-auditor:"))).toBe(false)

    f.completeWorker(eligibleAttempt.session_id)
    await drive(f.runtime)
    const started = (await startPromise) as { review: { state: string } }
    expect(started.review.state).toBe("report-ready")
    expect(f.events.filter((event) => event.startsWith("prompt-auditor:"))).toHaveLength(1)
    expect(await f.runtime.delegatedAgentCapacity.settings()).toMatchObject({
      limit: 1,
      active: 0,
      queued: 0,
    })
  } finally {
    if (f.sessions.get(busyAttempt.session_id)?.busy) f.completeWorker(busyAttempt.session_id)
    for (const attempt of f.store.attempts(eligibleReceipt.planID))
      if (f.sessions.get(attempt.session_id)?.busy) f.completeWorker(attempt.session_id)
    await f.runtime.tick().catch(() => undefined)
    await startPromise.catch(() => undefined)
  }
})
