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
  const staged = (await control.execute({
    requestID: "capacity-review-stage",
    action: "stage",
    planID: acceptedPlan.id,
    artifact: acceptedPlan.artifact!,
    targetBranch: "main",
    reason: "Stage the accepted candidate while the shared slot is occupied.",
  })) as { review: { id: string } }
  const state = () => new IntegrationReviewStore(f.repository).get(staged.review.id)?.state
  const prompts = () => f.events.filter((event) => event.startsWith("prompt-auditor:")).length
  await control.execute({
    requestID: "capacity-review-start",
    action: "start",
    reviewID: staged.review.id,
  })
  await f.runtime.tick()
  // A queued review keeps its place: asking again every tick must not move it back.
  const place = () =>
    f.repository.read((db) =>
      db
        .query<{ queue_order: number }, []>(
          "SELECT queue_order FROM delegated_agent_admissions WHERE kind='native' AND state='queued'",
        )
        .get(),
    )
  const queued = place()
  expect(queued).not.toBeNull()
  await f.runtime.tick()
  expect(place()).toEqual(queued)
  expect(await f.runtime.delegatedAgentCapacity.settings()).toMatchObject({
    limit: 1,
    active: 1,
    queued: 2,
  })
  expect(state()).toBe("running")
  expect(prompts()).toBe(0)

  f.completeWorker(busyAttempt.session_id)
  await f.runtime.tick()
  await f.runtime.tick()
  const eligibleAttempt = f.store.attempts(eligibleReceipt.planID)[0]!
  expect(eligibleAttempt.state).toBe("running")
  expect(prompts()).toBe(0)

  f.completeWorker(eligibleAttempt.session_id)
  await drive(f.runtime)
  expect(state()).toBe("reported")
  expect(prompts()).toBe(1)
  expect(await f.runtime.delegatedAgentCapacity.settings()).toMatchObject({
    limit: 1,
    active: 0,
    queued: 0,
  })
})

test("rejecting a queued review gives its slot request back", async () => {
  const f = fixture({
    delayed: true,
    commit: true,
    taskFiles: [{ name: "accepted", path: "accepted.txt" }],
  })
  await runPlan(f)
  await f.runtime.tick()
  f.completeWorker(f.store.attempts(f.receipt.planID)[0]!.session_id)
  await drive(f.runtime)
  await capacityLimit(f, 1)
  const plan = f.store.plan(f.receipt.planID)!
  const busy = f.store.submit(
    f.inputFor([f.createTask("busy", "busy.txt")], { requestID: "reject-busy-plan" }),
    "owner",
  )
  await runPlan(f, busy.planID, "reject-busy-start")
  await f.runtime.tick()
  const control = await registeredIntegrationReview(f.runtime)
  const { review } = (await control.execute({
    requestID: "reject-stage",
    action: "stage",
    planID: plan.id,
    artifact: plan.artifact!,
    targetBranch: "main",
    reason: "Stage",
  })) as { review: { id: string } }
  await control.execute({ requestID: "reject-start", action: "start", reviewID: review.id })
  await f.runtime.tick()
  expect(await f.runtime.delegatedAgentCapacity.settings()).toMatchObject({ queued: 1 })
  await control.execute({
    requestID: "reject-reject",
    action: "reject",
    reviewID: review.id,
    reason: "No longer wanted",
  })
  expect(await f.runtime.delegatedAgentCapacity.settings()).toMatchObject({ queued: 0 })
})
