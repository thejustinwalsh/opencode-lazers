import { expect, test } from "bun:test"
import { useRuntimeFixtureCleanup } from "./runtime.fixture.ts"
import { reproduceUnpromptedRetainedRepairFenceFailure } from "./retained-repair-recovery/fixture.ts"
import { retainedRepairVerificationFailure } from "./retained-repair-recovery/verification-failure-fixture.ts"
import { planWorkNodes } from "./task-cancel.ts"
import { assertModelSwitchSession } from "./owned-model-switch.ts"
import { attemptModel } from "./attempt-model.ts"

useRuntimeFixtureCleanup()

const replacement = { providerID: "openai", id: "gpt-6.1-sol", variant: "high" }

test("a runtime-released retained repair changes route and resumes without replacing its attempt or cancellation history", async () => {
  const state = await reproduceUnpromptedRetainedRepairFenceFailure()
  const { store, runtime } = state.reopened
  expect(store.plan(state.planID)?.state).toBe("blocked")
  expect(store.attempts(state.planID)[0]?.state).toBe("cancelled")
  expect(planWorkNodes(store, state.planID)[0]?.state).toBe("blocked")
  expect(
    store.hasActivity(state.planID, state.task.id, { events: ["TASK_CANCEL_REQUESTED"] }),
  ).toBe(false)
  const repair = store.latestRetainedRepair(state.planID, state.task.id)
  const previousPrompts = state.f.events.filter((event) => event.startsWith("prompt:")).length
  let switches = 0
  state.f.host.switchModel = async (input) => {
    await input.confirm()
    assertModelSwitchSession(state.worker, input)
    switches++
    state.worker.model = input.to
  }
  expect(
    await runtime.command(
      {
        requestID: "released-repair-route",
        planID: state.planID,
        action: "change-model",
        taskID: state.task.id,
        attemptID: state.original.id,
        expectedModel: state.worker.model,
        model: replacement,
        reason: "Explicitly authorized route recovery of this runtime-released repair",
      },
      "owner",
    ),
  ).toMatchObject({ status: "retained-model-changed" })
  expect(switches).toBe(1)
  expect(attemptModel(store, state.original)).toEqual(replacement)
  expect(store.attempts(state.planID)[0]?.state).toBe("cancelled")
  expect(store.attempts(state.planID)[0]?.policy).toBe(state.original.policy)
  expect(store.latestRetainedRepair(state.planID, state.task.id)).toEqual(repair)
  expect(state.f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(
    previousPrompts,
  )

  const promptedRoutes: unknown[] = []
  const prompt = state.f.host.prompt
  state.f.host.prompt = async (input) => {
    promptedRoutes.push(input.model)
    await prompt(input)
  }
  await runtime.command(
    {
      requestID: "continue-released-repair-route",
      planID: state.planID,
      action: "resume",
      taskID: state.task.id,
      attemptID: state.original.id,
      reason: "Continue the same explicitly recovered repair",
    },
    "owner",
  )
  await runtime.tick()
  expect(promptedRoutes).toEqual([replacement])
  expect(store.attempts(state.planID)).toHaveLength(1)
  expect(store.attempts(state.planID)[0]).toMatchObject({
    id: state.original.id,
    session_id: state.original.session_id,
    workspace: state.original.workspace,
    policy: state.original.policy,
  })
})

test("an explicitly cancelled retained repair cannot change route", async () => {
  const state = await retainedRepairVerificationFailure()
  const { runtime, store } = state.f
  await runtime.command(
    {
      requestID: "cancel-retained-repair",
      planID: state.planID,
      taskID: state.task.id,
      attemptID: state.failed.id,
      action: "cancel",
      reason: "The owner intentionally drops this task",
    },
    "owner",
  )
  expect(planWorkNodes(store, state.planID)[0]?.state).toBe("cancelled")
  let switches = 0
  state.f.host.switchModel = async () => {
    switches++
  }
  await expect(
    runtime.command(
      {
        requestID: "refuse-intentionally-cancelled-route",
        planID: state.planID,
        taskID: state.task.id,
        attemptID: state.failed.id,
        action: "change-model",
        expectedModel: state.worker.model,
        model: replacement,
        reason: "Route authorization does not reverse intentional cancellation",
      },
      "owner",
    ),
  ).rejects.toThrow()
  expect(switches).toBe(0)
  expect(store.attempts(state.planID)[0]?.policy).toBe(state.failed.policy)
  expect(
    store.latestTransition(state.planID, state.task.id, "MODEL_CHANGE_INTENDED"),
  ).toBeUndefined()
})
