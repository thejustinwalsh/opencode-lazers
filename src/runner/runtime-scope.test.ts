import { expect, test } from "bun:test"
import { existsSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TaskRepository } from "../storage.ts"
import { git } from "./artifacts.ts"
import { RunnerStore } from "./store.ts"
import { getTaskDetail } from "../tasks/stream-query.ts"
import { taskInstructions } from "../tasks/instructions.ts"
import { settleVerification } from "../../test/runner/verification-driver.ts"
import {
  acceptIntegrationReview,
  TaskRuntime,
  acceptedScope,
  cleanup,
  drive,
  fixture,
  runPlan,
  taskEvents,
  useRuntimeFixtureCleanup,
} from "./runtime.fixture.ts"

useRuntimeFixtureCleanup()

test("active scope amendments durably update the same worker after it fetched old instructions and survive reopen", async () => {
  const f = fixture({
    delayed: true,
    outside: true,
    repair: true,
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  const planID = f.receipt.planID
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(planID)[0]!
  const original = f.repository.get(attempt.task_id)
  const fetched = taskInstructions(await getTaskDetail(f.repository, { taskID: attempt.task_id }))
  expect(fetched).not.toContain("escape.txt")
  const command = {
    requestID: "allow-test",
    planID,
    action: "amend-scope",
    taskID: attempt.task_id,
    scopeAdditions: ["escape.txt"],
    reason: "Keep the reviewed legitimate dependency test.",
  }
  f.sessions.set("second", { ...f.sessions.get("owner")!, id: "second" })
  await expect(f.runtime.command(command, attempt.session_id)).rejects.toThrow("live Architect")
  const result = await f.runtime.command(command, "second")
  expect(await f.runtime.command(command, "second")).toEqual(result)
  expect(f.store.plan(planID)?.owner).toBe("owner")
  expect(f.store.latestTransition(planID, attempt.task_id, "SCOPE_AMENDED")).toMatchObject({
    caller: "second",
  })
  const effects = f.store.effects(planID).filter((effect) => effect.kind === "scope-instruction")
  expect(effects).toHaveLength(2)
  expect(effects[0]!.state).toBe("completed")
  expect(effects[1]!.state).toBe("intended")
  expect(f.instructions.size).toBe(1)
  expect(f.store.attempts(planID)).toHaveLength(1)
  await f.runtime.stop()
  const repository = new TaskRepository(f.repository.path, f.root)
  const store = new RunnerStore(repository)
  store.atomic((db) => db.query("UPDATE runner_leases SET expires_at=0").run())
  const runtime = new TaskRuntime(store, f.host, "project", undefined, {
    autoResumeInterrupted: false,
  })
  try {
    await drive(runtime, 3)
    const effect = store.effects(planID).find((item) => item.id === effects[1]!.id)!
    expect(effect.state).toBe("completed")
    expect(JSON.parse(effect.receipt!)).toMatchObject({
      nativeEntryConfirmed: true,
      modelConsumption: "unknown",
    })
    const entries = [...f.instructions.get(attempt.session_id)!.values()]
    expect(entries).toHaveLength(1)
    expect(entries[0]).toContain(attempt.task_id)
    expect(entries[0]).toContain(attempt.id)
    expect(entries[0]).toContain('["a.txt","escape.txt"]')
    expect(entries[0]).toContain("original acceptance and verification")
    expect(f.sessions.get(attempt.session_id)!.busy).toBe(true)
    expect(
      f.events.filter(
        (event) =>
          event.startsWith("create:") || event.startsWith("prompt:") || event.startsWith("stop:"),
      ),
    ).toHaveLength(2)
    expect(store.attempts(planID)).toHaveLength(1)
    expect(repository.get(attempt.task_id)).toEqual(original)
    f.completeWorker(attempt.session_id)
    await drive(runtime, 5)
    expect(store.plan(planID)!.state).toBe("accepted")
    expect(store.attempts(planID)).toHaveLength(1)
    const progress = store.progressFacts([attempt.id])
    expect(progress.map((fact) => fact.kind)).toContain("artifact")
    expect(progress.map((fact) => fact.kind)).toContain("verification")
    expect(progress.some((fact) => JSON.parse(fact.payload).outcome === "accepted")).toBe(true)
    expect(JSON.parse(progress.find((fact) => fact.kind === "verification")!.payload).result).toBe(
      "passed",
    )
  } finally {
    await runtime.stop()
    repository.close()
  }
})

test("failed and lost scope-update replies recover keyed delivery without workers, repairs or wait churn", async () => {
  for (const lostResponse of [false, true]) {
    const f = fixture({ delayed: true, repair: true, taskFiles: [{ name: "a", path: "a.txt" }] })
    const planID = f.receipt.planID
    await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
    await drive(f.runtime, 2)
    const attempt = f.store.attempts(planID)[0]!
    const originalUpdate = f.host.updateInstruction
    let unavailable = true
    f.host.updateInstruction = async (input) => {
      if (!unavailable || lostResponse) await originalUpdate(input)
      if (unavailable) throw new Error("Native update response unavailable")
    }
    await f.runtime.command(
      {
        requestID: "allow-test",
        planID,
        action: "amend-scope",
        taskID: attempt.task_id,
        scopeAdditions: ["dependency.test.ts"],
        reason: "Reviewed test.",
      },
      "owner",
    )
    await f.runtime.tick()
    const blocked = f.store.plan(planID)!
    expect(blocked.state).toBe("blocked")
    expect(f.store.effects(planID).at(-1)!.state).toBe("uncertain")
    expect(f.instructions.size).toBe(1)
    expect(
      [...f.instructions.get(attempt.session_id)!.values()][0]!.includes("dependency.test.ts"),
    ).toBe(lostResponse)
    await drive(f.runtime, 3)
    expect(f.store.plan(planID)!.version).toBe(blocked.version)
    unavailable = false
    await f.runtime.stop()
    f.store.atomic((db) => db.query("UPDATE runner_leases SET expires_at=0").run())
    const reopened = new TaskRuntime(f.store, f.host, "project", undefined, {
      autoResumeInterrupted: false,
    })
    try {
      await drive(reopened, 2)
      expect(f.store.effects(planID).at(-1)!.state).toBe("completed")
      expect(f.events.filter((event) => event.startsWith("instruction:"))).toHaveLength(2)
      // The hold named this effect, so it ends when the effect settles.
      expect(f.store.plan(planID)!).toMatchObject({ state: "running", reason: null })
      await reopened.command(
        {
          requestID: "resume-after-receipt",
          planID,
          action: "reconcile",
        },
        "owner",
      )
      expect(f.store.plan(planID)!.state).toBe("running")
      expect(f.store.attempts(planID)).toHaveLength(1)
      expect(f.store.attempts(planID)[0]!.id).toBe(attempt.id)
      expect(
        f.events.filter((event) => event.startsWith("create:") || event.startsWith("prompt:")),
      ).toHaveLength(2)
      expect(
        f.store.activity(planID, attempt.task_id).filter((event) => event.event === "REPAIR"),
      ).toHaveLength(0)
      expect(f.sessions.get(attempt.session_id)!.busy).toBe(true)
    } finally {
      await reopened.stop()
    }
  }
})

test("cancellation suppresses a pending scope instruction rather than waking a stopped worker", async () => {
  const f = fixture({ delayed: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  const planID = f.receipt.planID
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 2)
  await f.runtime.command(
    {
      requestID: "allow-test",
      planID,
      action: "amend-scope",
      taskID: f.tasks[0]!.id,
      scopeAdditions: ["dependency.test.ts"],
      reason: "Reviewed test.",
    },
    "owner",
  )
  await f.runtime.command(
    {
      requestID: "cancel",
      planID,
      action: "cancel",
    },
    "owner",
  )
  await drive(f.runtime, 4)
  expect(f.instructions.size).toBe(1)
  expect([...f.instructions.values()][0]!.values().next().value).not.toContain("dependency.test.ts")
  const effect = f.store.effects(planID).findLast((item) => item.kind === "scope-instruction")!
  expect(effect.state).toBe("completed")
  expect(JSON.parse(effect.receipt!).skipped).toBe(true)
  expect(f.store.attempts(planID)).toHaveLength(1)
})

test("task integration records a reviewed landing on a checked-out non-main branch without finalizing the plan or disturbing active dependencies", async () => {
  const f = fixture({ delayed: true })
  const planID = f.receipt.planID
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 2)
  const first = f.store.attempts(planID)[0]!
  f.completeWorker(first.session_id)
  await drive(f.runtime, 3)
  const node = f.store.nodes(planID)[0]!
  const successorTaskID = f.tasks[1]!.id
  expect(node.state).toBe("accepted")
  expect(f.store.attempts(planID)).toHaveLength(1)
  expect(f.store.execution(successorTaskID)?.waitingOn).toEqual([node.task_id])
  git(f.root, ["checkout", "-b", "feature"])
  const command = {
    requestID: "land-first",
    planID,
    action: "integrated",
    taskID: node.task_id,
    artifact: node.artifact!,
    targetBranch: "feature",
    reason: "Reviewed accepted task and passing checks.",
  }
  await expect(f.runtime.command(command, "other")).rejects.toThrow(
    "A live Architect session of this project must command the plan",
  )
  await expect(f.runtime.command({ ...command, taskID: successorTaskID }, "owner")).rejects.toThrow(
    "accepted task",
  )
  await expect(f.runtime.command({ ...command, artifact: f.base }, "owner")).rejects.toThrow(
    "accepted task artifact",
  )
  await expect(f.runtime.command({ ...command, targetBranch: "other" }, "owner")).rejects.toThrow(
    "reviewed target branch",
  )
  await expect(f.runtime.command(command, "owner")).rejects.toThrow()
  expect(git(f.root, ["branch", "--show-current"])).toBe("feature")
  git(f.root, ["merge", "--ff-only", node.artifact!])
  await acceptIntegrationReview(f, {
    planID,
    taskID: node.task_id,
    targetBranch: "feature",
  })
  expect(f.store.attempts(planID)).toHaveLength(1)
  const before = structuredClone({
    plan: f.store.plan(planID),
    nodes: f.store.nodes(planID),
    attempts: f.store.attempts(planID),
    sessions: [...f.sessions],
    events: f.events,
  })
  const result = await f.runtime.command(command, "owner")
  expect(result).toMatchObject({
    status: "task-integration-recorded",
    version: before.plan!.version + 1,
  })
  expect(await f.runtime.command(command, "owner")).toEqual(result)
  expect(f.store.plan(planID)).toEqual({ ...before.plan!, version: before.plan!.version + 1 })
  expect(f.store.nodes(planID)).toEqual(before.nodes)
  expect(f.store.attempts(planID)).toEqual(before.attempts)
  expect([...f.sessions]).toEqual(before.sessions)
  expect(f.events).toEqual(before.events)
  expect(existsSync(first.workspace)).toBe(true)
  expect(f.store.execution(successorTaskID)?.waitingOn).toEqual([])
  expect(
    f.store
      .activity(planID, node.task_id)
      .filter((event) => event.event === "TASK_INTEGRATION_RECORDED"),
  ).toHaveLength(1)
  await f.runtime.tick()
  expect(f.store.attempts(planID)).toHaveLength(2)
  expect(f.store.attempts(planID)[1]!.base_commit).toBe(git(f.root, ["rev-parse", "HEAD"]))
})

test("a new file beside the scoped file is accepted with no hold and shown in the acceptance notice", async () => {
  const f = fixture({ outside: true, repair: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  const planID = f.receipt.planID
  const task = f.tasks[0]!
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 5)
  expect(f.store.plan(planID)!.state).toBe("accepted")
  expect(f.store.attempts(planID)).toHaveLength(1)
  expect(taskEvents(f, planID, task.id, "SCOPE_DECISION_REQUIRED")).toHaveLength(0)
  const scope = acceptedScope(f, planID)!
  expect(scope.created).toEqual([{ path: "escape.txt", class: "allowed-new" }])
  expect(scope.divergences).toEqual([])
})

test("a created file named in createScope is expected, and an expected file never created is noted", async () => {
  const f = fixture({
    outside: true,
    createScope: [
      { path: "escape.txt", purpose: "the escape helper" },
      { path: "never.txt", purpose: "not created" },
    ],
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  const planID = f.receipt.planID
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 5)
  expect(f.store.plan(planID)!.state).toBe("accepted")
  const scope = acceptedScope(f, planID)!
  expect(scope.created).toEqual([
    { path: "escape.txt", class: "expected-new", purpose: "the escape helper" },
  ])
  expect(scope.missingExpected).toEqual([{ path: "never.txt", purpose: "not created" }])
})

test("a protected change holds without spending repair; naming the exact path releases it", async () => {
  const f = fixture({
    outside: true,
    repair: true,
    protectedScope: ["escape.txt"],
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  const planID = f.receipt.planID
  const task = f.tasks[0]!
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 4)
  const blocked = f.store.plan(planID)!
  const first = f.store.attempts(planID)[0]!
  expect(blocked.state).toBe("blocked")
  expect(blocked.reason).toContain("protected paths")
  expect(blocked.reason).toContain("escape.txt")
  expect(first.state).toBe("verifying")
  expect(taskEvents(f, planID, task.id, "REPAIR")).toHaveLength(0)
  expect(taskEvents(f, planID, task.id, "SCOPE_DECISION_REQUIRED")[0]!.payload).toContain(
    '"kind":"protected"',
  )
  const history = f.store.activity(planID, task.id)
  await drive(f.runtime, 5)
  expect(f.store.plan(planID)!.version).toBe(blocked.version)
  expect(f.store.activity(planID, task.id)).toEqual(history)
  await expect(
    f.runtime.command(
      {
        requestID: "return-protected",
        action: "request-changes",
        planID,
        taskID: task.id,
        reason: "Revise the change.",
      },
      "owner",
    ),
  ).rejects.toThrow("current plan hold")
  expect(f.store.plan(planID)!.version).toBe(blocked.version)
  // A glob does not release protection; an exact reviewed path does.
  await f.runtime.command(
    {
      requestID: "authorize-dependency",
      planID,
      action: "amend-scope",
      taskID: task.id,
      scopeAdditions: ["escape.txt"],
      reason: "Reviewed dependency belongs to this implementation.",
    },
    "owner",
  )
  await drive(f.runtime, 2)
  await f.runtime.command({ requestID: "review-candidate", planID, action: "reconcile" }, "owner")
  await drive(f.runtime, 5)
  expect(f.store.plan(planID)!.state).toBe("accepted")
  expect(f.store.attempts(planID)).toHaveLength(1)
})

test("an edit to an existing file outside the scope is accepted with a recorded divergence report", async () => {
  const f = fixture({
    writes: [{ path: "seed.txt", content: "changed by the worker\n" }],
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  const planID = f.receipt.planID
  const task = f.tasks[0]!
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 4)
  // Checks passed; the divergence rides acceptance instead of holding the plan.
  expect(f.store.plan(planID)!.state).toBe("accepted")
  const attempt = f.store.attempts(planID)[0]!
  expect(attempt.state).toBe("accepted")
  expect(f.store.nodes(planID)[0]!.state).toBe("accepted")
  expect(
    f.store
      .effects(planID)
      .some((effect) => effect.kind === "verify:content" && effect.state === "completed"),
  ).toBe(true)
  expect(taskEvents(f, planID, task.id, "REPAIR")).toHaveLength(0)
  expect(taskEvents(f, planID, task.id, "SCOPE_DECISION_REQUIRED")).toHaveLength(0)
  const reported = JSON.parse(taskEvents(f, planID, task.id, "SCOPE_REPORTED").at(-1)!.payload)
  expect(reported.divergences.map((item: { path: string }) => item.path)).toEqual(["seed.txt"])
  // It stays accepted with no churn.
  const version = f.store.plan(planID)!.version
  const history = f.store.activity(planID, task.id)
  await drive(f.runtime, 5)
  expect(f.store.plan(planID)!.version).toBe(version)
  expect(f.store.activity(planID, task.id)).toEqual(history)
})

test("a verified candidate with an out-of-scope edit is accepted without amendment or replay", async () => {
  const f = fixture({
    taskFiles: [{ name: "a", path: "src/change.ts" }],
    writes: [{ path: "seed.ts", content: "export const seed=1\n" }],
    checkCommand: "bun fmt --check src/change.ts seed.ts",
    combinedCheckCommand: "true",
  })
  const planID = f.receipt.planID
  const task = f.tasks[0]!
  await runPlan(f)
  await drive(f.runtime, 5)

  const attempt = f.store.attempts(planID)[0]!
  const preparation = f.store.effects(planID).filter((effect) => effect.kind === "mechanical-fix")
  const checks = f.store.effects(planID).filter((effect) => effect.kind === "verify:content")
  expect(f.store.plan(planID)!.state).toBe("accepted")
  expect(attempt.state).toBe("accepted")
  expect(preparation).toHaveLength(1)
  expect(preparation[0]!.state).toBe("completed")
  expect(checks).toHaveLength(1)
  expect(checks[0]!.state).toBe("completed")
  // One attempt, one prompt, no amendment decision: acceptance carries the divergence report.
  expect(f.store.attempts(planID)).toHaveLength(1)
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(1)
  expect(taskEvents(f, planID, task.id, "SCOPE_DECISION_REQUIRED")).toHaveLength(0)
  const reported = JSON.parse(taskEvents(f, planID, task.id, "SCOPE_REPORTED").at(-1)!.payload)
  expect(reported.divergences.map((item: { path: string }) => item.path)).toEqual(["seed.ts"])
})

test("workspace changes after the candidate checks do not replay the worker or re-open acceptance", async () => {
  const f = fixture({
    taskFiles: [{ name: "a", path: "src/change.ts" }],
    writes: [{ path: "seed.ts", content: "export const seed=1\n" }],
    checkCommand: "bun fmt --check src/change.ts seed.ts",
    combinedCheckCommand: "true",
  })
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 5)
  const attempt = f.store.attempts(planID)[0]!
  expect(f.store.plan(planID)!.state).toBe("accepted")
  writeFileSync(join(attempt.workspace, "src/change.ts"), "export const changedAfterCheck = 1\n")

  await drive(f.runtime, 4)

  expect(f.store.plan(planID)!.state).toBe("accepted")
  expect(f.store.attempts(planID)).toHaveLength(1)
  expect(f.store.effects(planID).filter((effect) => effect.kind === "mechanical-fix")).toHaveLength(
    1,
  )
  expect(f.store.effects(planID).filter((effect) => effect.kind === "verify:content")).toHaveLength(
    1,
  )
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(1)
})

test("a failing check repairs on its own cause and the divergence rides acceptance afterwards", async () => {
  const marker = join(tmpdir(), `lazers-scope-tries-${crypto.randomUUID()}`)
  cleanup.push(() => rmSync(marker, { force: true }))
  const f = fixture({
    repair: true,
    writes: [
      { path: "seed.txt", content: "changed by the worker\n", turn: 1 },
      { path: "seed.txt", content: "baseline\n", turn: 2 },
    ],
    taskFiles: [{ name: "a", path: "a.txt" }],
    checkCommand: (_name, path) =>
      `[ -f '${marker}' ] || { touch '${marker}'; echo first-try-fails; exit 7; }; test "$(cat ${path})" = "a"`,
  })
  const planID = f.receipt.planID
  const task = f.tasks[0]!
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await f.runtime.tick()
  await settleVerification(f.runtime)
  const repairs = taskEvents(f, planID, task.id, "CHECK_FEEDBACK")
  expect(repairs).toHaveLength(1)
  // The repair carries the check failure only; scope pressure is gone.
  expect(JSON.stringify(repairs[0])).not.toContain("outside the task's scope")
  const attempts = f.store.attempts(planID)
  expect(attempts).toHaveLength(1)
  await f.runtime.tick()
  const prompt = f.sessions.get(attempts[0]!.session_id)!.messages.at(-1)!.text
  expect(prompt).toContain("first-try-fails")
  expect(prompt).not.toContain("These changes are outside the task's scope")
  f.completeWorker(attempts[0]!.session_id)
  await settleVerification(f.runtime)
  await drive(f.runtime, 3)
  expect(f.store.plan(planID)!.state).toBe("accepted")
  expect(taskEvents(f, planID, task.id, "SCOPE_DECISION_REQUIRED")).toHaveLength(0)
  const reported = JSON.parse(taskEvents(f, planID, task.id, "SCOPE_REPORTED").at(-1)!.payload)
  expect(reported.divergences.map((item: { path: string }) => item.path)).toContain("seed.txt")
})

test("a divergence alone accepts the task with the repair unspent and no hold", async () => {
  const f = fixture({
    repair: true,
    writes: [{ path: "seed.txt", content: "kept on purpose\n" }],
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  const planID = f.receipt.planID
  const task = f.tasks[0]!
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await f.runtime.tick()
  const session = f.store.attempts(planID)[0]!.session_id
  f.sessions.get(session)!.messages.push({
    id: "final",
    text: "Done. seed.txt changed because the seed must match a.txt.",
  })
  await settleVerification(f.runtime)
  await drive(f.runtime, 3)
  expect(f.store.attempts(planID)).toHaveLength(1)
  expect(taskEvents(f, planID, task.id, "REPAIR")).toHaveLength(0)
  const plan = f.store.plan(planID)!
  expect(plan.state).toBe("accepted")
  expect(taskEvents(f, planID, task.id, "SCOPE_DECISION_REQUIRED")).toHaveLength(0)
  const reported = JSON.parse(taskEvents(f, planID, task.id, "SCOPE_REPORTED").at(-1)!.payload)
  expect(reported.divergences.map((item: { path: string }) => item.path)).toEqual(["seed.txt"])
})

test("a divergence accepts without any worker reason on record", async () => {
  const f = fixture({
    repair: true,
    writes: [{ path: "seed.txt", content: "x\n" }],
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  await f.runtime.command({ requestID: "run", planID: f.receipt.planID, action: "run" }, "owner")
  await drive(f.runtime, 4)
  expect(f.store.plan(f.receipt.planID)!.state).toBe("accepted")
  expect(f.store.plan(f.receipt.planID)!.reason).toBeNull()
})

test("a kept divergence still accepts without spending the repair or a send-back", async () => {
  const f = fixture({
    repair: true,
    writes: [{ path: "seed.txt", content: "changed\n" }],
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  const planID = f.receipt.planID
  const task = f.tasks[0]!
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 4)
  expect(f.store.plan(planID)!.state).toBe("accepted")
  expect(taskEvents(f, planID, task.id, "SCOPE_SENT_BACK")).toHaveLength(0)
  expect(taskEvents(f, planID, task.id, "REPAIR")).toHaveLength(0)
  const reported = JSON.parse(taskEvents(f, planID, task.id, "SCOPE_REPORTED").at(-1)!.payload)
  expect(reported.divergences.map((item: { path: string }) => item.path)).toEqual(["seed.txt"])
})

test("reservations include created paths, so two tasks creating in one folder run serially", async () => {
  const options = {
    delayed: true,
    independent: true,
    taskFiles: [
      { name: "a", path: "a.txt" },
      { name: "b", path: "b.txt" },
    ],
  }
  const free = fixture(options)
  await free.runtime.command(
    { requestID: "run", planID: free.receipt.planID, action: "run" },
    "owner",
  )
  await drive(free.runtime, 3)
  expect(free.store.attempts(free.receipt.planID).length).toBe(2)
  const f = fixture({ ...options, createScope: [{ path: "shared/", purpose: "new shared code" }] })
  expect(f.store.effectiveReservationScope(f.tasks[0]!.id)).toEqual(["a.txt", "shared/**"])
  expect(f.store.effectiveWriteScope(f.tasks[0]!.id)).toEqual(["a.txt"])
  await f.runtime.command({ requestID: "run", planID: f.receipt.planID, action: "run" }, "owner")
  await drive(f.runtime, 3)
  expect(f.store.attempts(f.receipt.planID).length).toBe(1)
})

test("scope amendments preserve the specification and recover dependency edits in the same attempt", async () => {
  const f = fixture({ outside: true, delayed: true })
  const planID = f.receipt.planID
  const task = f.tasks[0]!
  const original = f.repository.get(task.id)
  await f.runtime.command({ requestID: "scope-run", planID, action: "run" }, "owner")
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(planID)[0]!
  expect(attempt.state).toBe("running")
  const command = {
    requestID: "allow-dependency",
    planID,
    action: "amend-scope" as const,
    taskID: task.id,
    scopeAdditions: ["escape.txt"],
    reason: "The existing implementation needs this dependency file.",
  }
  await expect(f.runtime.command(command, "other-owner")).rejects.toThrow(
    "A live Architect session of this project must command the plan",
  )
  await expect(
    f.runtime.command({ ...command, scopeAdditions: ["../outside"] }, "owner"),
  ).rejects.toThrow()
  const receipt = await f.runtime.command(command, "owner")
  expect(await f.runtime.command(command, "owner")).toEqual(receipt)
  expect(f.repository.get(task.id)).toEqual(original)
  expect(f.store.effectiveWriteScope(task.id)).toEqual(["a.txt", "escape.txt"])
  const reopenedRepository = new TaskRepository(f.repository.path, f.root)
  try {
    const reopened = new RunnerStore(reopenedRepository)
    expect(reopened.effectiveWriteScope(task.id)).toEqual(["a.txt", "escape.txt"])
    expect(reopenedRepository.get(task.id)).toEqual(original)
  } finally {
    reopenedRepository.close()
  }
  const currentInstructions = taskInstructions(
    await getTaskDetail(f.repository, { taskID: task.id }),
  )
  // The current scope replaces conflicting original-plus-amendment prose.
  expect(currentInstructions).toContain("## Write scope\n- a.txt\n- escape.txt")
  expect(currentInstructions.match(/^- escape\.txt$/gm)).toHaveLength(1)
  expect(
    f.store.activity(planID, task.id).filter((event) => event.event === "SCOPE_AMENDED"),
  ).toHaveLength(1)
  const now = f.store.plan(planID)!.version
  const unchanged = await f.runtime.command({ ...command, requestID: "duplicate-path" }, "owner")
  expect(unchanged).toMatchObject({ status: "scope-unchanged", version: now })
  f.completeWorker(attempt.session_id)
  await drive(f.runtime, 2)
  expect(f.store.nodes(planID)[0]!.state).toBe("accepted")
  expect(f.store.attempts(planID).filter((item) => item.task_id === task.id)).toHaveLength(1)
  expect(f.events.filter((event) => event.startsWith("stop:"))).toHaveLength(1)
  expect(f.store.effectiveWriteScope(f.tasks[1]!.id)).toEqual(["b.txt"])
  await expect(
    f.runtime.command(
      {
        ...command,
        requestID: "too-late",
        scopeAdditions: ["another.txt"],
      },
      "owner",
    ),
  ).rejects.toThrow("unfinished work")
})

test("scope amendment rejects active overlap and reserves amended scope before later dispatch", async () => {
  const f = fixture({ independent: true, delayed: true })
  const planID = f.receipt.planID
  await f.runtime.command({ requestID: "scope-run", planID, action: "run" }, "owner")
  await drive(f.runtime, 2)
  expect(f.store.attempts(planID)).toHaveLength(2)
  const version = f.store.plan(planID)!.version
  await expect(
    f.runtime.command(
      {
        requestID: "conflicting-amendment",
        planID,
        action: "amend-scope",
        taskID: f.tasks[0]!.id,
        scopeAdditions: ["b.txt"],
        reason: "Would overlap active work.",
      },
      "owner",
    ),
  ).rejects.toThrow("conflicts with active task")
  expect(f.store.plan(planID)!.version).toBe(version)
  expect(f.store.effectiveWriteScope(f.tasks[0]!.id)).toEqual(["a.txt"])

  const queued = fixture({ independent: true, delayed: true })
  const queuedPlan = queued.receipt.planID
  await queued.runtime.command(
    {
      requestID: "queued-amendment",
      planID: queuedPlan,
      action: "amend-scope",
      taskID: queued.tasks[0]!.id,
      scopeAdditions: ["b.txt"],
      reason: "Reserve dependency before dispatch.",
    },
    "owner",
  )
  await queued.runtime.command(
    { requestID: "queued-run", planID: queuedPlan, action: "run" },
    "owner",
  )
  await drive(queued.runtime, 2)
  expect(queued.store.attempts(queuedPlan)).toHaveLength(1)
  expect(queued.store.attempts(queuedPlan)[0]!.task_id).toBe(queued.tasks[0]!.id)
})

test("scope amendment requires this plan's unfinished task and explicit additive authorization", async () => {
  const f = fixture({ delayed: true })
  const planID = f.receipt.planID
  const command = {
    requestID: "invalid-scope",
    planID,
    action: "amend-scope",
    taskID: crypto.randomUUID(),
    scopeAdditions: ["dependency.ts"],
    reason: "Authorize dependency.",
  }
  await expect(f.runtime.command(command, "owner")).rejects.toThrow("unfinished work")
  await expect(
    f.runtime.command(
      {
        requestID: command.requestID,
        planID,
        action: "amend-scope",
        taskID: f.tasks[0]!.id,
        scopeAdditions: command.scopeAdditions,
      },
      "owner",
    ),
  ).rejects.toThrow("amend-scope requires reason")
  await expect(
    f.runtime.command({ ...command, taskID: f.tasks[0]!.id, scopeAdditions: [] }, "owner"),
  ).rejects.toThrow()
  expect(f.store.plan(planID)!.version).toBe(1)
})

test("a write-scope overlap during mechanical preparation is a warning and never a hold", async () => {
  const f = fixture({
    taskFiles: [{ name: "a", path: "src/result.ts" }],
    checkCommand: "bun fmt --check src/result.ts",
    combinedCheckCommand: "test -f src/result.ts",
  })
  // Another active attempt reserves an overlapping scope.
  ;(
    Reflect.get(f.runtime, "dispatchModule") as {
      preparationAllowed: (attempt: { state: string }) => boolean
    }
  ).preparationAllowed = (attempt) => attempt.state !== "verifying"
  await runPlan(f)
  await drive(f.runtime, 18)
  const plan = f.store.plan(f.receipt.planID)!
  const attempt = f.store.attempts(plan.id)[0]!
  expect(plan.state).toBe("accepted")
  expect(plan.reason ?? "").not.toContain("scope reservation")
  expect(f.store.latestTransition(plan.id, attempt.task_id, "SCOPE_OVERLAP_WARNING")).toMatchObject(
    {
      attemptID: attempt.id,
    },
  )
})
