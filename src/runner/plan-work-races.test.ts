import { writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { VerificationReview } from "./verification-review.ts"
import { expect, test } from "bun:test"
import {
  fixture,
  runPlan,
  drive,
  capacityLimit,
  useRuntimeFixtureCleanup,
} from "./runtime.fixture.ts"
import { planMachine, planWorkDecision } from "./plan-machine.ts"
import type { PlanLifecycleState } from "./plan-machine.ts"

useRuntimeFixtureCleanup()
type Fixture = ReturnType<typeof fixture>
const files = ["a", "b", "c"].map((name) => ({ name, path: `${name}.txt` }))
function atDecision(f: Fixture, act: () => Promise<unknown>, when = () => true) {
  const capacity = f.runtime.delegatedAgentCapacity
  const original = capacity.cancelRunnerQueue.bind(capacity)
  let fired = false
  capacity.cancelRunnerQueue = async (...args) => {
    const result = await original(...args)
    if (!fired && args[1] !== undefined && when()) {
      fired = true
      await act()
    }
    return result
  }
  return () => fired
}

test("only the real running plan state can select work", () => {
  for (const state of Object.keys(planMachine.config.states!) as PlanLifecycleState[])
    if (state !== "running")
      expect(
        planWorkDecision(
          { nodes: [], selected: 1, outstanding: 0, reservations: 0, paused: false },
          state,
        ),
      ).toBeUndefined()
})

for (const action of ["retry", "reassign"] as const) {
  test(`${action} at capacity await wins over a captured finish decision`, async () => {
    const f = fixture({
      delayed: true,
      independent: true,
      commit: true,
      taskFiles: files.slice(0, 2),
      combinedCheckCommand: "true",
    })
    const planID = f.receipt.planID
    await capacityLimit(f, 1)
    await runPlan(f)
    await drive(f.runtime, 2)
    await f.runtime.command(
      { requestID: "cancel-unstarted", planID, taskID: f.tasks[1]!.id, action: "cancel" },
      "owner",
    )
    f.sessions.set("owner2", { ...structuredClone(f.sessions.get("owner")!), id: "owner2" })
    const fired = atDecision(
      f,
      () =>
        f.runtime.command(
          action === "retry"
            ? {
                requestID: "new-retry",
                planID,
                taskID: f.tasks[1]!.id,
                action,
                reason: "Implement it after all",
              }
            : {
                requestID: "new-owner",
                planID,
                action,
                targetSessionID: "owner2",
                reason: "New coordinator",
              },
          "owner",
        ),
      () => f.store.nodes(planID).some((n) => n.state === "accepted"),
    )
    f.completeWorker(f.store.attempts(planID)[0]!.session_id)
    await drive(f.runtime, 9)
    expect(fired()).toBe(true)
    if (action === "retry") {
      expect(f.store.plan(planID)?.state).toBe("running")
      expect(f.store.nodes(planID).find((n) => n.task_id === f.tasks[1]!.id)?.state).toBe("running")
    } else {
      expect(f.store.plan(planID)?.owner).toBe("owner2")
      expect(f.store.plan(planID)?.state).toBe("accepted")
    }
  })
}

test("whole-plan cancel at capacity await cannot become a failed-task hold", async () => {
  const f = fixture({ delayed: true, taskFiles: files.slice(0, 1) })
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(planID)[0]!
  f.completeWorker(attempt.session_id)
  f.store.atomic((db) => {
    db.query("UPDATE runner_attempts SET state='failed' WHERE id=?").run(attempt.id)
    db.query("UPDATE runner_nodes SET state='failed',reason='exit 7' WHERE plan_id=?").run(planID)
  })
  const fired = atDecision(f, () =>
    f.runtime.command({ requestID: "new-plan-cancel", planID, action: "cancel" }, "owner"),
  )
  await drive(f.runtime, 6)
  expect(fired()).toBe(true)
  expect(f.store.plan(planID)?.state).toBe("cancelled")
})

test("all cancelled tasks settle even while an afterPlans prerequisite is still working", async () => {
  const f = fixture({ delayed: true, taskFiles: files.slice(0, 1) })
  const task = f.createTask("b", "b.txt")
  const child = f.store.submit(
    { ...f.inputFor([task], { requestID: "child" }), afterPlans: [f.receipt.planID] },
    "owner",
  )
  await runPlan(f)
  await runPlan(f, child.planID, "run-child")
  await drive(f.runtime, 2)
  await f.runtime.command(
    { requestID: "cancel-waiting-child", planID: child.planID, taskID: task.id, action: "cancel" },
    "owner",
  )
  await drive(f.runtime, 5)
  expect(f.store.plan(child.planID)?.state).toBe("cancelled")
  expect(f.store.attempts(child.planID)).toHaveLength(0)
  expect(f.store.plan(f.receipt.planID)?.state).toBe("running")
})

test("cancelled middle task preserves the transitive prerequisite and emits no premature queue review", async () => {
  const f = fixture({ delayed: true, commit: true, taskFiles: files, combinedCheckCommand: "true" })
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 2)
  await f.runtime.command(
    { requestID: "cancel-middle", planID, taskID: f.tasks[1]!.id, action: "cancel" },
    "owner",
  )
  await drive(f.runtime, 3)
  expect(f.store.attempts(planID).map((a) => a.task_id)).toEqual([f.tasks[0]!.id])
  expect(JSON.parse(f.store.plan(planID)!.body).dependencies).toEqual([
    { prerequisite: f.tasks[0]!.id, successor: f.tasks[1]!.id },
    { prerequisite: f.tasks[0]!.id, successor: f.tasks[2]!.id },
  ])
  const events = f.store
    .read((db) =>
      db
        .query<{ event: string }, [string]>(
          "SELECT event FROM runner_transitions WHERE plan_id=? ORDER BY id",
        )
        .all(planID),
    )
    .map((row) => row.event)
  const settled = events.lastIndexOf("TASK_CANCEL_SETTLED")
  const dropped = events.indexOf("DEPENDENCY_EDGE_DROPPED", settled)
  expect(dropped).toBeGreaterThan(settled)
  expect(events.slice(settled, dropped)).not.toContain("QUEUE_REVIEW_REQUESTED")
})

for (const afterAcceptance of [false, true]) {
  test(`a cancelled worker can be retried ${afterAcceptance ? "after combined acceptance" : "while a sibling works"}`, async () => {
    const f = fixture({
      delayed: true,
      independent: true,
      commit: true,
      taskFiles: files.slice(0, 2),
      combinedCheckCommand: "true",
    })
    const planID = f.receipt.planID
    await runPlan(f)
    await drive(f.runtime, 2)
    const first = f.store.attempts(planID).find((a) => a.task_id === f.tasks[0]!.id)!
    await f.runtime.command(
      { requestID: "cancel-worker", planID, taskID: first.task_id, action: "cancel" },
      "owner",
    )
    await drive(f.runtime, 3)
    if (afterAcceptance) {
      f.completeWorker(
        f.store.attempts(planID).find((a) => a.task_id === f.tasks[1]!.id)!.session_id,
      )
      await drive(f.runtime, 8)
      expect(f.store.plan(planID)?.state).toBe("accepted")
    }
    await f.runtime.command(
      {
        requestID: "retry-worker",
        planID,
        taskID: first.task_id,
        action: "retry",
        reason: "Continue this task",
      },
      "owner",
    )
    await drive(f.runtime, 3)
    expect(f.store.plan(planID)?.state).toBe("running")
    expect(f.store.attempts(planID).filter((a) => a.task_id === first.task_id)).toHaveLength(2)
  })
}

test("automatic cancellation needs no live Architect identity or contact permission", async () => {
  const f = fixture({ delayed: true, taskFiles: files.slice(0, 1) })
  const planID = f.receipt.planID
  await runPlan(f)
  await f.runtime.command(
    { requestID: "cancel-before-start", planID, taskID: f.tasks[0]!.id, action: "cancel" },
    "owner",
  )
  f.store.setArchitectContact("paused", "No model calls during settlement")
  f.sessions.delete("owner")
  await drive(f.runtime, 4)
  expect(f.store.plan(planID)?.state).toBe("cancelled")
  expect(f.store.latestTransition(planID, null, "CANCEL_REQUESTED")).toMatchObject({
    caller: "runtime",
  })
})

test("a verification failure can be cancelled without first resurrecting the worker", async () => {
  const f = fixture({ delayed: true, fail: true, taskFiles: files.slice(0, 1) })
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(planID)[0]!
  f.completeWorker(attempt.session_id)
  await drive(f.runtime, 5)
  expect(f.store.plan(planID)?.state).toBe("blocked")
  await f.runtime.command(
    { requestID: "cancel-failed", planID, taskID: attempt.task_id, action: "cancel" },
    "owner",
  )
  await drive(f.runtime, 5)
  expect(f.store.nodes(planID)[0]?.state).toBe("cancelled")
  expect(f.store.plan(planID)?.state).toBe("cancelled")
  expect(f.store.attempts(planID)).toHaveLength(1)
})

test("retrying a cancelled successor retains its live prerequisite", async () => {
  const f = fixture({ delayed: true, commit: true, taskFiles: files.slice(0, 2) })
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 2)
  await f.runtime.command(
    { requestID: "cancel-b", planID, taskID: f.tasks[1]!.id, action: "cancel" },
    "owner",
  )
  await drive(f.runtime, 2)
  await f.runtime.command(
    {
      requestID: "retry-b",
      planID,
      taskID: f.tasks[1]!.id,
      action: "retry",
      reason: "Restore this task",
    },
    "owner",
  )
  await drive(f.runtime, 3)
  expect(f.store.attempts(planID).map((a) => a.task_id)).toEqual([f.tasks[0]!.id])
  expect(JSON.parse(f.store.plan(planID)!.body).dependencies).toEqual([
    { prerequisite: f.tasks[0]!.id, successor: f.tasks[1]!.id },
  ])
})

test("cancelling failed work releases its own hold and starts an independent sibling", async () => {
  const f = fixture({ delayed: true, fail: true, independent: true, taskFiles: files.slice(0, 2) })
  const planID = f.receipt.planID
  await capacityLimit(f, 1)
  await runPlan(f)
  await drive(f.runtime, 2)
  const first = f.store.attempts(planID)[0]!
  f.completeWorker(first.session_id)
  await drive(f.runtime, 5)
  expect(f.store.plan(planID)?.state).toBe("blocked")
  await f.runtime.command(
    { requestID: "drop-failed", planID, taskID: first.task_id, action: "cancel" },
    "owner",
  )
  await drive(f.runtime, 3)
  expect(f.store.plan(planID)?.state).toBe("running")
  expect(f.store.attempts(planID).find((a) => a.task_id === f.tasks[1]!.id)?.state).toBe("running")
})

test("two retained cancellation worktrees do not alternate plan notices on every cleanup pass", async () => {
  let now = Date.now()
  const f = fixture({
    delayed: true,
    commit: true,
    independent: true,
    taskFiles: files.slice(0, 2),
    now: () => now,
  })
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 2)
  for (const task of f.tasks)
    await f.runtime.command(
      { requestID: `cancel-${task.id}`, planID, taskID: task.id, action: "cancel" },
      "owner",
    )
  await drive(f.runtime, 8)
  expect(f.store.plan(planID)?.state).toBe("cancelled")
  const count = () =>
    f.store.read(
      (db) =>
        db
          .query<{ n: number }, [string]>(
            "SELECT count(*) AS n FROM runner_transitions WHERE plan_id=? AND event='CANCELLATION_CLEANUP_HELD'",
          )
          .get(planID)!.n,
    )
  const baseline = count()
  expect(baseline).toBe(1)
  for (let pass = 0; pass < 3; pass++) {
    now += 61_000
    await drive(f.runtime, 2)
  }
  expect(count()).toBe(baseline)
})

test("retry after acceptance clears the obsolete artifact and a failing combined check can resume", async () => {
  const marker = join(tmpdir(), `lazers-combined-failure-${crypto.randomUUID()}`)
  try {
    const f = fixture({
      delayed: true,
      independent: true,
      commit: true,
      taskFiles: files.slice(0, 2),
      combinedCheckCommand: `test ! -f '${marker}'`,
    })
    const planID = f.receipt.planID
    await runPlan(f)
    await drive(f.runtime, 2)
    const first = f.store.attempts(planID).find((a) => a.task_id === f.tasks[0]!.id)!
    await f.runtime.command(
      { requestID: "cancel-a", planID, taskID: first.task_id, action: "cancel" },
      "owner",
    )
    await drive(f.runtime, 3)
    f.completeWorker(f.store.attempts(planID).find((a) => a.task_id === f.tasks[1]!.id)!.session_id)
    await drive(f.runtime, 8)
    expect(f.store.plan(planID)?.state).toBe("accepted")
    await f.runtime.command(
      { requestID: "retry-a", planID, taskID: first.task_id, action: "retry", reason: "Restore a" },
      "owner",
    )
    expect(f.store.plan(planID)?.artifact).toBeNull()
    await drive(f.runtime, 3)
    writeFileSync(marker, "fail")
    const replacement = f.store
      .attempts(planID)
      .filter((a) => a.task_id === first.task_id)
      .at(-1)!
    f.completeWorker(replacement.session_id)
    await drive(f.runtime, 8)
    expect(f.store.plan(planID)).toMatchObject({ state: "blocked", artifact: null })
    rmSync(marker)
    await f.runtime.command(
      {
        requestID: "resume-combined",
        planID,
        action: "resume",
        reason: "The failing check was corrected",
      },
      "owner",
    )
    await drive(f.runtime, 8)
    expect(f.store.plan(planID)?.state).toBe("accepted")
  } finally {
    rmSync(marker, { force: true })
  }
})

test("late missing-evidence failure cannot overwrite a whole-plan cancellation", async () => {
  const f = fixture({ delayed: true, commit: true, taskFiles: files.slice(0, 1) })
  const planID = f.receipt.planID
  const verification = Reflect.get(f.runtime, "verificationReview") as Pick<
    VerificationReview,
    "missingEvidence"
  >
  const original = verification.missingEvidence.bind(verification)
  let fired = false
  verification.missingEvidence = async (...args) => {
    if (!fired && args[1].some((criterion) => criterion.id === "combined")) {
      fired = true
      await f.runtime.command(
        { requestID: "cancel-during-evidence", planID, action: "cancel" },
        "owner",
      )
      return ["late failure"]
    }
    return original(...args)
  }
  await runPlan(f)
  await drive(f.runtime, 2)
  f.completeWorker(f.store.attempts(planID)[0]!.session_id)
  await drive(f.runtime, 8)
  expect(fired).toBe(true)
  expect(f.store.plan(planID)?.state).toBe("cancelled")
})

test("late verification failure cannot overwrite a newer task retry", async () => {
  const f = fixture({
    delayed: true,
    independent: true,
    commit: true,
    taskFiles: files.slice(0, 2),
    combinedCheckCommand: "true",
  })
  const planID = f.receipt.planID
  await capacityLimit(f, 1)
  await runPlan(f)
  await drive(f.runtime, 2)
  await f.runtime.command(
    { requestID: "cancel-unstarted-b", planID, taskID: f.tasks[1]!.id, action: "cancel" },
    "owner",
  )
  const verification = Reflect.get(f.runtime, "verificationReview") as Pick<
    VerificationReview,
    "missingEvidence"
  >
  const original = verification.missingEvidence.bind(verification)
  let fired = false
  verification.missingEvidence = async (...args) => {
    if (!fired && args[1].some((criterion) => criterion.id === "combined")) {
      fired = true
      await f.runtime.command(
        {
          requestID: "retry-during-evidence",
          planID,
          taskID: f.tasks[1]!.id,
          action: "retry",
          reason: "Restore this task",
        },
        "owner",
      )
      return ["obsolete failure"]
    }
    return original(...args)
  }
  f.completeWorker(f.store.attempts(planID)[0]!.session_id)
  await drive(f.runtime, 8)
  expect(fired).toBe(true)
  expect(f.store.plan(planID)?.state).toBe("running")
  expect(f.store.attempts(planID).find((a) => a.task_id === f.tasks[1]!.id)?.state).toBe("running")
})
