import { expect, test } from "bun:test"
import { runbook } from "../../src/guidance/index.ts"
import { git } from "../../src/runner/artifacts.ts"
import {
  drive,
  fixture,
  registeredIntegrationReview,
  runPlan,
  useRuntimeFixtureCleanup,
} from "../../src/runner/runtime.fixture.ts"

useRuntimeFixtureCleanup()

test("the integration runbook's registered control sequence can stage through landing", async () => {
  const f = fixture({ commit: true, taskFiles: [{ name: "checkout", path: "checkout.ts" }] })
  await runPlan(f)
  await drive(f.runtime)
  const plan = f.store.plan(f.receipt.planID)!
  expect(plan.state).toBe("accepted")
  git(f.root, ["merge", "--ff-only", plan.artifact!])
  const control = await registeredIntegrationReview(f.runtime)

  const staged = (await control.execute({
    requestID: "runbook-stage",
    action: "stage",
    planID: plan.id,
    artifact: plan.artifact!,
    targetBranch: "main",
    reason: "Stage the accepted combined candidate for Auditor review.",
  })) as { review: { id: string }; actions: string[]; guidance: string }
  expect(staged.actions).toContain("start")
  expect(staged.guidance).toBe(runbook("integration-review"))

  await control.execute({
    requestID: "runbook-start",
    action: "start",
    reviewID: staged.review.id,
  })
  await f.runtime.tick()
  const inspected = (await control.execute({
    action: "inspect",
    reviewID: staged.review.id,
  })) as {
    review: { state: string; problems: string[]; report: { checks: unknown[] } }
    history: { items: unknown[] }
  }
  expect(inspected.review).toMatchObject({ state: "reported", problems: [] })
  expect(inspected.review.report.checks.length).toBeGreaterThan(0)
  expect(inspected.history.items.length).toBeGreaterThan(0)

  const landed = await f.runtime.command(
    {
      requestID: "runbook-land",
      planID: plan.id,
      action: "integrated",
      artifact: plan.artifact!,
      targetBranch: "main",
      reason: "Record the reviewed landing.",
    },
    "owner",
  )
  expect(landed).toMatchObject({ status: "cleanup-requested" })
})

test("Auditor completes unchanged review using the runtime result without executing again", async () => {
  const f = fixture({
    commit: true,
    auditorUseRuntimeReceipts: true,
    taskFiles: [{ name: "checkout", path: "checkout.ts" }],
  })
  await runPlan(f)
  await drive(f.runtime)
  const plan = f.store.plan(f.receipt.planID)!
  const control = await registeredIntegrationReview(f.runtime)
  const stage = (await control.execute({
    requestID: "runtime-receipts-stage",
    action: "stage",
    planID: plan.id,
    artifact: plan.artifact!,
    targetBranch: "main",
    reason: "Review the exact verified candidate",
  })) as { review: { id: string; checks: { runtimeReceipt?: unknown }[] } }
  expect(stage.review.checks.length).toBeGreaterThan(0)
  expect(stage.review.checks.every((check) => check.runtimeReceipt)).toBe(true)
  await control.execute({
    requestID: "runtime-receipts-start",
    action: "start",
    reviewID: stage.review.id,
  })
  await f.runtime.tick()
  expect(await control.execute({ action: "inspect", reviewID: stage.review.id })).toMatchObject({
    review: { state: "reported", problems: [], report: { checks: [], coverage: { selected: [] } } },
  })
})
