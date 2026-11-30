import { expect, test } from "bun:test"
import {
  fixture,
  holdFailedAttempt,
  reopenRuntime,
  runPlan,
  useRuntimeFixtureCleanup,
} from "./runtime.fixture.ts"
import { assertModelSwitchSession } from "./owned-model-switch.ts"
import { attemptModel } from "./attempt-model.ts"
import type { HostSession } from "./host.ts"
import { retainedRepairVerificationFailure } from "./retained-repair-recovery/verification-failure-fixture.ts"

useRuntimeFixtureCleanup()
const from = { providerID: "anthropic", id: "old-worker", variant: "max" }
const to = { providerID: "openai", id: "gpt-6.1-sol", variant: "high" }

test("a failed retained repair changes its current route without rewriting its repair authorization history", async () => {
  const state = await retainedRepairVerificationFailure()
  const { f, worker, failed, planID, task } = state
  const originalRepair = f.store.latestRetainedRepair(planID, task.id)
  const routes: unknown[] = []
  const prompt = f.host.prompt
  f.host.prompt = async (input) => {
    routes.push(input.model)
    await prompt(input)
  }
  f.host.switchModel = async (input) => {
    await input.confirm()
    assertModelSwitchSession(worker, input)
    worker.model = input.to
  }
  expect(
    await f.runtime.command(
      {
        requestID: "retained-repair-route",
        planID,
        action: "change-model",
        taskID: task.id,
        attemptID: failed.id,
        expectedModel: worker.model,
        model: to,
        reason: "Explicit route recovery for this failed retained repair",
      },
      "owner",
    ),
  ).toMatchObject({ status: "retained-model-changed" })
  expect(f.store.latestRetainedRepair(planID, task.id)).toEqual(originalRepair)
  state.breakCheck(false)
  await f.runtime.command(
    {
      requestID: "resume-retained-repair-route",
      planID,
      action: "resume",
      taskID: task.id,
      attemptID: failed.id,
      reason: "Continue the same authorized repair",
    },
    "owner",
  )
  await f.runtime.tick()
  expect(routes).toEqual([to])
  expect(f.store.attempts(planID)).toHaveLength(1)
  expect(f.store.attempts(planID)[0]!.policy).toBe(failed.policy)
})

async function stopped(workerAgent = "auditor") {
  const f = fixture({
    delayed: true,
    workerAgent,
    workerModel: from,
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  const state = await holdFailedAttempt(f)
  Object.assign(state.worker, { pendingInput: false, pendingPermissions: 0, pendingForms: 0 })
  let switches = 0
  f.host.switchModel = async (input) => {
    await input.confirm()
    assertModelSwitchSession(state.worker, input)
    switches++
    state.worker.model = input.to
  }
  const command = {
    requestID: "authorized-retained-route",
    planID: state.planID,
    action: "change-model",
    taskID: state.attempt.task_id,
    attemptID: state.attempt.id,
    expectedModel: from,
    model: to,
    reason: "Justin explicitly authorized Sol high recovery",
  }
  return { f, ...state, command, switches: () => switches }
}

test("a retained custom worker can switch only its own native route", async () => {
  const { f, worker, attempt, command, switches } = await stopped("project-reviewer")
  worker.agent = "other-native-agent"
  await expect(f.runtime.command(command, "owner")).rejects.toThrow()
  expect(switches()).toBe(0)

  worker.agent = "project-reviewer"
  expect(await f.runtime.command(command, "owner")).toMatchObject({
    status: "retained-model-changed",
  })
  expect(switches()).toBe(1)
  expect(attemptModel(f.store, attempt)).toEqual(to)
  expect(f.store.attempts(command.planID)[0]!.policy).toBe(attempt.policy)
})

test("explicit provider and effort change continues the same failed attempt without rewriting admission policy", async () => {
  const { f, attempt, worker, command, switches } = await stopped()
  const policy = attempt.policy
  const events = f.events.length
  expect(await f.runtime.command(command, "owner")).toMatchObject({
    status: "retained-model-changed",
  })
  expect(await f.runtime.command(command, "owner")).toMatchObject({
    status: "retained-model-changed",
  })
  expect(switches()).toBe(1)
  expect(f.events).toHaveLength(events)
  expect(f.store.attempts(command.planID)).toHaveLength(1)
  expect(f.store.attempts(command.planID)[0]!.policy).toBe(policy)
  expect(attemptModel(f.store, attempt)).toEqual(to)
  const prompts: unknown[] = []
  const prompt = f.host.prompt
  f.host.prompt = async (input) => {
    prompts.push(input.model)
    await prompt(input)
  }
  await f.runtime.command(
    {
      requestID: "resume-after-switch",
      planID: command.planID,
      action: "resume",
      taskID: attempt.task_id,
      attemptID: attempt.id,
      reason: "Continue retained work",
    },
    "owner",
  )
  await f.runtime.tick()
  expect(prompts).toEqual([to])
  expect(f.store.attempts(command.planID)[0]).toMatchObject({
    id: attempt.id,
    session_id: attempt.session_id,
    workspace: attempt.workspace,
    policy,
  })
  expect(worker.model).toEqual(to)
})

test("lost native acknowledgement settles from target readback without resending", async () => {
  const { f, command, switches } = await stopped()
  const change = f.host.switchModel!
  f.host.switchModel = async (input) => {
    await change(input)
    throw new Error("ack lost")
  }
  expect(await f.runtime.command(command, "owner")).toMatchObject({
    status: "retained-model-changed",
  })
  expect(switches()).toBe(1)
  const effect = f.store.effects(command.planID).find((item) => item.kind === "model-switch")!
  expect(effect.state).toBe("completed")
  expect(JSON.parse(effect.receipt!).reconciled).toBe(true)
})

test("uncertain delivery survives exact replay, blocks continuation and never replays the native switch", async () => {
  const { f, worker, attempt, command } = await stopped()
  let sends = 0
  f.host.switchModel = async () => {
    sends++
    throw new Error("transport lost")
  }
  expect(await f.runtime.command(command, "owner")).toMatchObject({
    status: "model-change-uncertain",
  })
  expect(await f.runtime.command(command, "owner")).toMatchObject({
    status: "model-change-uncertain",
  })
  expect(sends).toBe(1)
  await expect(
    f.runtime.command(
      {
        requestID: "uncertain-resume",
        planID: command.planID,
        action: "resume",
        taskID: attempt.task_id,
        attemptID: attempt.id,
      },
      "owner",
    ),
  ).rejects.toThrow()
  // A later native read proves the already-requested target, not a second delivery.
  worker.model = to
  await f.runtime.stop()
  const reopened = reopenRuntime(f)
  expect(await reopened.runtime.command(command, "owner")).toMatchObject({
    status: "retained-model-changed",
  })
  expect(sends).toBe(1)
})

test("changing the future plan snapshot does not rewrite the failed worker's admission route", async () => {
  const { f, attempt, worker, command } = await stopped()
  await f.runtime.command(
    {
      requestID: "future-before-retained",
      planID: command.planID,
      action: "change-model",
      expectedModel: from,
      model: to,
      reason: "User authorized the future plan route as well",
    },
    "owner",
  )
  expect(worker.model).toEqual(from)
  expect(f.store.attempts(command.planID)[0]!.policy).toBe(attempt.policy)
  expect(await f.runtime.command(command, "owner")).toMatchObject({
    status: "retained-model-changed",
  })
  expect(worker.model).toEqual(to)
})

const refusals: [string, (worker: HostSession) => void][] = [
  [
    "busy",
    (worker) => {
      worker.busy = true
    },
  ],
  [
    "foreign project",
    (worker) => {
      worker.projectID = "foreign"
    },
  ],
  [
    "foreign owner",
    (worker) => {
      worker.metadata = { lazersAttemptID: "foreign" }
    },
  ],
  [
    "pending input",
    (worker) => {
      worker.pendingInput = true
    },
  ],
  [
    "permission",
    (worker) => {
      worker.pendingPermissions = 1
    },
  ],
  [
    "form",
    (worker) => {
      worker.pendingForms = 1
    },
  ],
  [
    "background job",
    (worker) => {
      worker.pendingJobs = 1
    },
  ],
  [
    "shell",
    (worker) => {
      worker.runningShells = 1
    },
  ],
  [
    "child",
    (worker) => {
      worker.activeChildren = 1
    },
  ],
  [
    "route mismatch",
    (worker) => {
      worker.model = to
    },
  ],
  [
    "archived",
    (worker) => {
      worker.archived = true
    },
  ],
]
for (const [name, mutate] of refusals)
  test(`model change refuses ${name} without sending`, async () => {
    const { f, worker, command, switches, attempt } = await stopped()
    mutate(worker)
    await expect(f.runtime.command(command, "owner")).rejects.toThrow()
    expect(switches()).toBe(0)
    expect(f.store.attempts(command.planID)[0]!.policy).toBe(attempt.policy)
  })

test("cancelled work and a mismatched attempt cannot change route", async () => {
  const { f, attempt, command, switches } = await stopped()
  await expect(
    f.runtime.command({ ...command, attemptID: crypto.randomUUID() }, "owner"),
  ).rejects.toThrow()
  await f.runtime.command(
    { requestID: "intentional-stop", planID: command.planID, action: "cancel" },
    "owner",
  )
  await expect(f.runtime.command(command, "owner")).rejects.toThrow()
  expect(switches()).toBe(0)
  expect(f.store.attempts(command.planID)[0]!.id).toBe(attempt.id)
})

for (const explicit of [false, true])
  test(`future plan dispatch updates ${explicit ? "explicit override" : "admission snapshot"} and preserves pause`, async () => {
    const f = fixture({
      delayed: true,
      workerAgent: "auditor",
      taskFiles: [{ name: "a", path: "a.txt" }],
      ...(explicit ? { workerModel: from } : {}),
    })
    f.host.workerModel = async () => from
    await runPlan(f)
    await f.runtime.command(
      {
        requestID: "credit-pause",
        planID: f.receipt.planID,
        action: "pause",
        reason: "No new dispatch",
      },
      "owner",
    )
    const before = f.store.plan(f.receipt.planID)!
    expect(JSON.parse(before.body).workerModel).toEqual(explicit ? from : undefined)
    const changed = await f.runtime.command(
      {
        requestID: "future-model",
        planID: before.id,
        action: "change-model",
        expectedModel: from,
        model: to,
        reason: "Explicit Sol high replacement authorization",
      },
      "owner",
    )
    expect(changed).toMatchObject({ status: "plan-model-changed" })
    expect(f.store.dispatchPause(before.id)?.reason).toBe("No new dispatch")
    expect(f.store.attempts(before.id)).toHaveLength(0)
    expect(f.store.latestTransition(before.id, null, "PLAN_MODEL_CHANGED")).toMatchObject({
      previousSelection: explicit ? "explicit-plan-selection" : "admission-snapshot",
      from,
      to,
    })
    await f.runtime.command(
      { requestID: "allow-test-dispatch", planID: before.id, action: "unpause" },
      "owner",
    )
    await f.runtime.tick()
    expect(JSON.parse(f.store.attempts(before.id)[0]!.policy).model).toEqual(to)
  })
