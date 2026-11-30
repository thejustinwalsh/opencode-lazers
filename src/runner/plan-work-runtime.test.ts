import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import {
  fixture,
  runPlan,
  drive,
  reopenRuntime,
  capacityLimit,
  includeArtifact,
  acceptIntegrationReview,
  useRuntimeFixtureCleanup,
} from "./runtime.fixture.ts"

useRuntimeFixtureCleanup()

for (const restart of [false, true]) {
  test(`pause → cancel → ${restart ? "restart → " : ""}unpause → dispatch → review → integration`, async () => {
    const f = fixture({
      delayed: true,
      independent: true,
      commit: true,
      combinedCheckCommand: 'test "$(cat b.txt c.txt)" = "bc"',
      taskFiles: [
        { name: "a", path: "a.txt" },
        { name: "b", path: "b.txt" },
        { name: "c", path: "c.txt" },
      ],
    })
    const planID = f.receipt.planID
    await capacityLimit(f, 1)
    await runPlan(f)
    await drive(f.runtime, 2)
    const target = f.store.attempts(planID).find((a) => a.state === "running")!
    expect(target.task_id).toBe(f.tasks[0]!.id)
    await f.runtime.command(
      { requestID: "pause", planID, action: "pause", reason: "operator pause" },
      "owner",
    )
    await f.runtime.command(
      { requestID: "cancel-a", planID, taskID: target.task_id, action: "cancel" },
      "owner",
    )
    await drive(f.runtime, 4)
    expect(f.store.nodes(planID).find((n) => n.task_id === target.task_id)?.state).toBe("cancelled")
    expect(existsSync(target.workspace)).toBe(true)
    // Reproduce the legacy plan-wide hold. Only its current reason, not an old receipt, is needed.
    f.store.atomic((db) =>
      db
        .query(
          "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'blocked'),reason=? WHERE id=?",
        )
        .run(`Task ${target.task_id}: cancelled`, planID),
    )
    let runtime = f.runtime
    if (restart) {
      await runtime.stop()
      runtime = reopenRuntime(f).runtime
    }
    await drive(runtime, 2)
    expect(f.store.plan(planID)?.state).toBe("running")
    expect(f.store.dispatchPause(planID)?.reason).toBe("operator pause")
    expect(f.store.attempts(planID).some((a) => a.state === "running")).toBe(false)
    await runtime.command({ requestID: "unpause", planID, action: "unpause" }, "owner")
    // unpause calls the production requestTick boundary; no test-driven tick precedes this assertion.
    expect(f.store.attempts(planID).some((a) => a.state === "running")).toBe(true)
    for (let turn = 0; turn < 16 && f.store.plan(planID)?.state !== "accepted"; turn++) {
      await drive(runtime, 2)
      for (const a of f.store.attempts(planID))
        if (a.state === "running") f.completeWorker(a.session_id)
    }
    expect(f.store.plan(planID)?.state).toBe("accepted")
    expect(f.store.nodes(planID).map((n) => n.state)).toEqual(["cancelled", "accepted", "accepted"])
    const prompts = f.events.filter((e) => e.startsWith("prompt:")).length
    await drive(runtime, 3)
    expect(f.events.filter((e) => e.startsWith("prompt:"))).toHaveLength(prompts)
    // Use the same production integration/review tools after either runtime lifetime.
    const artifact = f.store.plan(planID)!.artifact!
    includeArtifact(f, artifact)
    await acceptIntegrationReview(f, { planID, runtime })
    await runtime.command(
      {
        requestID: "land-survivors",
        planID,
        action: "integrated",
        artifact,
        targetBranch: "main",
        reason: "Review and land the surviving tasks",
      },
      "owner",
    )
    await drive(runtime, 8)
    expect(f.store.latestTransition(planID, null, "INTEGRATION_RECORDED")).toMatchObject({
      artifact,
      branch: "main",
    })
    // Integration succeeded. Cancelled, unmerged work must be retained for Architect disposition.
    expect(f.store.plan(planID)).toMatchObject({ state: "cleanup-blocked" })
    expect(f.store.plan(planID)?.reason).toContain("unmerged commits; preserve")
    for (const survivor of f.store.attempts(planID).filter((a) => a.task_id !== target.task_id))
      expect(existsSync(survivor.workspace)).toBe(false)
    expect(existsSync(target.workspace)).toBe(true)
  })
}

test("all tasks cancelled follows plan cancellation instead of waiting for an impossible artifact", async () => {
  const f = fixture({ delayed: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 2)
  await f.runtime.command(
    { requestID: "cancel-only", planID, taskID: f.tasks[0]!.id, action: "cancel" },
    "owner",
  )
  await drive(f.runtime, 8)
  expect(f.store.nodes(planID)[0]?.state).toBe("cancelled")
  expect(f.store.plan(planID)?.state).toBe("cancelled")
})

test("cancelling a prerequisite drops its edge and starts its successor without waiting for integration", async () => {
  const f = fixture({
    delayed: true,
    commit: true,
    combinedCheckCommand: 'test "$(cat b.txt)" = "b"',
    taskFiles: [
      { name: "a", path: "a.txt" },
      { name: "b", path: "b.txt" },
    ],
  })
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 2)
  await f.runtime.command(
    { requestID: "cancel-prerequisite", planID, taskID: f.tasks[0]!.id, action: "cancel" },
    "owner",
  )
  await drive(f.runtime, 4)
  const successor = f.store.attempts(planID).find((a) => a.task_id === f.tasks[1]!.id)!
  expect(successor.state).toBe("running")
  expect(JSON.parse(f.store.plan(planID)!.body).dependencies).toEqual([])
  f.completeWorker(successor.session_id)
  await drive(f.runtime, 8)
  expect({ state: f.store.plan(planID)?.state, reason: f.store.plan(planID)?.reason }).toEqual({
    state: "accepted",
    reason: null,
  })
})
