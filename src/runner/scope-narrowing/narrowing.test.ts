import { expect, test } from "bun:test"
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { TaskRepository } from "../../storage.ts"
import { getTaskDetail } from "../../tasks/stream-query.ts"
import { taskInstructions } from "../../tasks/instructions.ts"
import { classifyChange } from "../scope.ts"
import { RunnerStore } from "../store.ts"
import { TaskRuntime, drive, fixture, useRuntimeFixtureCleanup } from "../runtime.fixture.ts"

useRuntimeFixtureCleanup()

/** Task a owns the broad original `src/**`; task b's `src/b/y.txt` is disjoint from `src/a/**`. */
const broad = {
  independent: true,
  delayed: true,
  allowScopeOverlap: true,
  taskFiles: [
    { name: "a", path: "src/a/x.txt", scope: ["src/**"] },
    { name: "b", path: "src/b/y.txt" },
  ],
}

const narrow = (
  planID: string,
  taskID: string,
  scopeReplacement: string[],
  requestID = "narrow",
) => ({
  requestID,
  planID,
  action: "amend-scope",
  taskID,
  scopeReplacement,
  reason: "Checkpoint: the remaining work stays in src/a.",
})

/** What the Tasks projection shows for a task: its stored status and reason. */
const projected = (repository: TaskRepository, taskID: string) =>
  repository.read((db) =>
    db
      .query<{ status: string; reason: string | null }, [string]>(
        "SELECT status,reason FROM task_schedule WHERE task_id=?",
      )
      .get(taskID),
  )

test("narrowing an active isolated original scope frees disjoint work only after the instruction reaches the worker", async () => {
  const f = fixture(broad)
  const planID = f.receipt.planID
  const [a, b] = f.tasks as [(typeof f.tasks)[0], (typeof f.tasks)[0]]
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 3)
  expect(f.store.attempts(planID).map((attempt) => attempt.task_id)).toEqual([a.id])
  expect(projected(f.repository, b.id)?.reason ?? "").toContain("write scope")
  const attempt = f.store.attempts(planID)[0]!
  const original = f.repository.get(a.id)

  // The worker's reply is lost: delivery is uncertain and the broad reservation stays held.
  const update = f.host.updateInstruction
  let unavailable = true
  f.host.updateInstruction = async (input) => {
    if (unavailable) throw new Error("Native update response unavailable")
    await update(input)
  }
  const command = narrow(planID, a.id, ["src/a/**"])
  const result = await f.runtime.command(command, "owner")
  expect(result).toMatchObject({
    status: "scope-narrowed",
    writeScope: ["src/a/**"],
    removals: ["src/**"],
  })
  expect(await f.runtime.command(command, "owner")).toEqual(result)
  expect(f.repository.get(a.id)).toEqual(original)
  expect(f.store.effectiveWriteScope(a.id)).toEqual(["src/a/**"])
  expect(f.store.effectiveScope(a.id)).toMatchObject({ amended: [], released: [], strict: true })
  expect(f.store.effectiveReservationScope(a.id)).toEqual(["src/a/**", "src/**"])
  // The Tasks projection holds b behind the same retained reservation.
  expect(projected(f.repository, b.id)?.reason ?? "").toContain("write scope")
  await f.runtime.tick()
  const effect = f.store.effects(planID).findLast((item) => item.kind === "scope-instruction")!
  expect(effect.state).toBe("uncertain")
  await drive(f.runtime, 3)
  expect(f.store.attempts(planID)).toHaveLength(1)
  expect(f.store.effectiveReservationScope(a.id)).toContain("src/**")

  // Restart: the keyed instruction reaches the same session and the old reservation releases.
  unavailable = false
  await f.runtime.stop()
  const repository = new TaskRepository(f.repository.path, f.root)
  const store = new RunnerStore(repository)
  store.atomic((db) => db.query("UPDATE runner_leases SET expires_at=0").run())
  const runtime = new TaskRuntime(store, f.host, "project", undefined, {
    autoResumeInterrupted: false,
  })
  try {
    await drive(runtime, 3)
    expect(store.effects(planID).find((item) => item.id === effect.id)!.state).toBe("completed")
    const delivered = [...f.instructions.get(attempt.session_id)!.values()]
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain("Architect-narrowed execution scope")
    expect(delivered[0]).toContain('["src/a/**"]')
    expect(store.effectiveReservationScope(a.id)).toEqual(["src/a/**"])
    if (store.plan(planID)!.state === "blocked")
      await runtime.command({ requestID: "after-delivery", planID, action: "reconcile" }, "owner")
    await drive(runtime, 3)
    const attempts = store.attempts(planID)
    expect(attempts.map((item) => item.task_id).sort()).toEqual([a.id, b.id].sort())
    expect(attempts.find((item) => item.task_id === a.id)!.id).toBe(attempt.id)
    expect(attempts.find((item) => item.task_id === a.id)!.session_id).toBe(attempt.session_id)
    expect(store.plan(planID)!.id).toBe(planID)
    expect(repository.get(a.id)).toEqual(original)
    // The Tasks projection agrees with the runtime: b is no longer waiting on a's scope.
    expect(projected(repository, b.id)?.reason ?? "").not.toContain("write scope")
    expect(taskInstructions(await getTaskDetail(repository, { taskID: a.id }))).toContain(
      "narrowed by the Architect",
    )

    // Widening still goes through reviewed additions with conflict checks.
    await expect(
      runtime.command(
        {
          requestID: "widen-conflict",
          planID,
          action: "amend-scope",
          taskID: a.id,
          scopeAdditions: ["src/b/**"],
          reason: "Would overlap active b.",
        },
        "owner",
      ),
    ).rejects.toThrow("conflicts with active task")
    await runtime.command(
      {
        requestID: "widen",
        planID,
        action: "amend-scope",
        taskID: a.id,
        scopeAdditions: ["src/d/**"],
        reason: "Reviewed dependency.",
      },
      "owner",
    )
    expect(store.effectiveWriteScope(a.id)).toEqual(["src/a/**", "src/d/**"])
    expect(store.effectiveScope(a.id)).toMatchObject({ amended: ["src/d/**"], strict: true })
  } finally {
    await runtime.stop()
    repository.close()
  }
})

test("narrowing refuses uncovered committed and working changes, widening and ambiguous globs", async () => {
  const f = fixture({
    delayed: true,
    commit: true,
    taskFiles: [{ name: "a", path: "src/a/x.txt", scope: ["src/**"] }],
    writes: [{ path: "src/c/z.txt", content: "untracked" }],
  })
  const planID = f.receipt.planID
  const a = f.tasks[0]!
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 3)
  const version = f.store.plan(planID)!.version
  await expect(
    f.runtime.command(narrow(planID, a.id, ["src/a/**"], "dirty"), "owner"),
  ).rejects.toThrow("src/c/z.txt (added)")
  await expect(
    f.runtime.command(narrow(planID, a.id, ["src/c/**"], "committed"), "owner"),
  ).rejects.toThrow("src/a/x.txt (added)")
  await expect(
    f.runtime.command(narrow(planID, a.id, ["other/**"], "widen"), "owner"),
  ).rejects.toThrow("only narrows")
  await expect(
    f.runtime.command(narrow(planID, a.id, ["src/*.ts"], "glob"), "owner"),
  ).rejects.toThrow("ambiguous")
  await expect(
    f.runtime.command(
      { ...narrow(planID, a.id, ["src/a/**"], "mixed"), scopeAdditions: ["x.txt"] },
      "owner",
    ),
  ).rejects.toThrow()
  // The existing removal control still cannot drop original scope; narrowing is the explicit path.
  await expect(
    f.runtime.command(
      {
        requestID: "remove-original",
        planID,
        action: "amend-scope",
        taskID: a.id,
        scopeRemovals: ["src/**"],
        reason: "Old control.",
      },
      "owner",
    ),
  ).rejects.toThrow("cannot remove original task scope")
  expect(f.store.plan(planID)!.version).toBe(version)
  expect(f.store.effectiveWriteScope(a.id)).toEqual(["src/**"])
  // Both paths covered: accepted, and nothing in the workspace was touched.
  await f.runtime.command(narrow(planID, a.id, ["src/a/**", "src/c/z.txt"], "covered"), "owner")
  expect(f.store.effectiveWriteScope(a.id)).toEqual(["src/a/**", "src/c/z.txt"])
  const workspace = f.store.attempts(planID)[0]!.workspace
  expect(Bun.file(join(workspace, "src/c/z.txt")).size).toBeGreaterThan(0)
})

test("narrowing is refused for the shared checkout, stopped work and a pending adoption", async () => {
  const shared = fixture({
    shared: true,
    delayed: true,
    taskFiles: [{ name: "a", path: "src/a/x.txt", scope: ["src/**"] }],
  })
  await shared.runtime.command(
    { requestID: "run", planID: shared.receipt.planID, action: "run" },
    "owner",
  )
  await drive(shared.runtime, 3)
  await expect(
    shared.runtime.command(
      narrow(shared.receipt.planID, shared.tasks[0]!.id, ["src/a/**"]),
      "owner",
    ),
  ).rejects.toThrow("shared checkout")

  const stopped = fixture(broad)
  const planID = stopped.receipt.planID
  const a = stopped.tasks[0]!
  await stopped.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(stopped.runtime, 2)
  stopped.store.atomic((db) =>
    db.query("UPDATE runner_attempts SET state='failed' WHERE task_id=?").run(a.id),
  )
  await expect(
    stopped.runtime.command(narrow(planID, a.id, ["src/a/**"]), "owner"),
  ).rejects.toThrow("stopped work keeps its scope")

  const adopted = fixture(broad)
  const adoptedPlan = adopted.receipt.planID
  const task = adopted.tasks[0]!
  adopted.store.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_adoptions(id,plan_id,task_id,request_id,owner,plan_version,task_revision,attempt_id,
           node_state,attempt_state,old_artifact,descendant_commit,target_branch,landing_head,candidate_tree,
           input_fingerprint,environment_identity,reason,combined_artifact,state,created_at,updated_at)
         VALUES(?,?,?,'r','owner',1,1,'x','queued','failed','a','b','main','c','t','f','e','r','m','pending',1,1)`,
      )
      .run(crypto.randomUUID(), adoptedPlan, task.id),
  )
  await expect(
    adopted.runtime.command(narrow(adoptedPlan, task.id, ["src/a/**"]), "owner"),
  ).rejects.toThrow(/adoption/)
  expect(adopted.store.effectiveWriteScope(task.id)).toEqual(["src/**"])
})

test("an unstarted task narrows at once; naming a protected path releases nothing", async () => {
  const f = fixture({ ...broad, protectedScope: ["src/a/secret.txt"] })
  const planID = f.receipt.planID
  const [a, b] = f.tasks as [(typeof f.tasks)[0], (typeof f.tasks)[0]]
  await f.runtime.command(narrow(planID, a.id, ["src/a/x.txt", "src/a/secret.txt"]), "owner")
  const model = f.store.effectiveScope(a.id)
  expect(model).toMatchObject({ edit: ["src/a/x.txt", "src/a/secret.txt"], released: [] })
  expect(f.store.effectiveReservationScope(a.id)).toEqual(["src/a/x.txt", "src/a/secret.txt"])
  expect(classifyChange({ path: "src/a/secret.txt", status: "modified" }, model).class).toBe(
    "protected",
  )
  // Strict: nothing beside the narrowed file is implied.
  expect(classifyChange({ path: "src/a/beside.txt", status: "added" }, model).class).toBe(
    "divergence",
  )
  expect(classifyChange({ path: "src/a/x.test.txt", status: "modified" }, model).class).toBe(
    "divergence",
  )
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 3)
  expect(
    f.store
      .attempts(planID)
      .map((item) => item.task_id)
      .sort(),
  ).toEqual([a.id, b.id].sort())
})

test("an edit outside the narrowed scope is recorded, not held", async () => {
  const f = fixture({ ...broad, taskFiles: [broad.taskFiles[0]!] })
  const planID = f.receipt.planID
  const a = f.tasks[0]!
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 3)
  await f.runtime.command(narrow(planID, a.id, ["src/a/x.txt"]), "owner")
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(planID)[0]!
  // Beside the narrowed file: allowed-new under the broad scope, a divergence now.
  const late = join(attempt.workspace, "src/a/late.txt")
  mkdirSync(dirname(late), { recursive: true })
  writeFileSync(late, "late")
  f.completeWorker(attempt.session_id)
  await drive(f.runtime, 8)
  const plan = f.store.plan(planID)!
  expect(plan.state).toBe("accepted")
  const reported = JSON.parse(
    f.store
      .activity(planID, a.id)
      .filter((event) => event.event === "SCOPE_REPORTED")
      .at(-1)!.payload,
  )
  expect(reported.divergences.map((item: { path: string }) => item.path)).toContain(
    "src/a/late.txt",
  )
})

const single = { ...broad, taskFiles: [broad.taskFiles[0]!] }

test("narrow, re-widen and narrow again with the same scope and reason are distinct operations", async () => {
  const f = fixture(single)
  const planID = f.receipt.planID
  const a = f.tasks[0]!
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 3)
  const attempt = f.store.attempts(planID)[0]!
  await f.runtime.command(narrow(planID, a.id, ["src/a/**"], "narrow-1"), "owner")
  await drive(f.runtime, 2)
  await f.runtime.command(
    {
      requestID: "widen-back",
      planID,
      action: "amend-scope",
      taskID: a.id,
      scopeAdditions: ["src/**"],
      reason: "Reviewed: the original scope is needed again.",
    },
    "owner",
  )
  await drive(f.runtime, 2)
  expect(f.store.effectiveWriteScope(a.id)).toEqual(["src/a/**", "src/**"])
  const again = narrow(planID, a.id, ["src/a/**"], "narrow-2")
  const result = await f.runtime.command(again, "owner")
  expect(result).toMatchObject({ status: "scope-narrowed", removals: ["src/**"] })
  expect(await f.runtime.command(again, "owner")).toEqual(result)
  await drive(f.runtime, 2)
  const effects = f.store.effects(planID).filter((item) => item.kind === "scope-instruction")
  expect(effects).toHaveLength(4)
  expect(effects.every((item) => JSON.parse(item.receipt!).nativeEntryConfirmed)).toBe(true)
  // One native entry per attempt, upserted: the wider instruction does not outlive the narrowing.
  const entries = [...f.instructions.get(attempt.session_id)!.entries()]
  expect(entries).toEqual([[`lazers-scope-${attempt.id}`, expect.stringContaining("narrowed")]])
  expect(f.store.effectiveReservationScope(a.id)).toEqual(["src/a/**"])
  expect(f.store.attempts(planID).map((item) => item.id)).toEqual([attempt.id])
})

test("a lost update reply holds the broad reservation until reconcile confirms the same keyed entry", async () => {
  const f = fixture(broad)
  const planID = f.receipt.planID
  const [a, b] = f.tasks as [(typeof f.tasks)[0], (typeof f.tasks)[0]]
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 3)
  const update = f.host.updateInstruction
  let lose = true
  f.host.updateInstruction = async (input) => {
    await update(input)
    if (lose) throw new Error("Native update response lost")
  }
  await f.runtime.command(narrow(planID, a.id, ["src/a/**"]), "owner")
  await drive(f.runtime, 3)
  expect(f.store.effects(planID).findLast((item) => item.kind === "scope-instruction")!.state).toBe(
    "uncertain",
  )
  expect(f.store.effectiveReservationScope(a.id)).toContain("src/**")
  expect(f.store.attempts(planID)).toHaveLength(1)
  lose = false
  await f.runtime.command({ requestID: "reconcile", planID, action: "reconcile" }, "owner")
  await drive(f.runtime, 3)
  // The same keyed entry is read back: delivery is confirmed and the hold releases at once.
  expect(f.store.effectiveReservationScope(a.id)).toEqual(["src/a/**"])
  // The recovery hold the uncertain reply placed on the plan is the Architect's to clear.
  if (f.store.plan(planID)!.state === "blocked")
    await f.runtime.command({ requestID: "resume-plan", planID, action: "reconcile" }, "owner")
  await drive(f.runtime, 3)
  expect(
    f.store
      .attempts(planID)
      .map((item) => item.task_id)
      .sort(),
  ).toEqual([a.id, b.id].sort())
  expect(projected(f.repository, b.id)?.reason ?? "").not.toContain("write scope")
  expect(
    f.events.filter(
      (event) => event === `instruction:lazers-scope-${f.store.attempts(planID)[0]!.id}`,
    ),
  ).toHaveLength(2)
})

test("a live writer whose instruction settled undelivered keeps the hold until the same replacement renews it", async () => {
  let wakes = 0
  const f = fixture({ ...broad, wakeScheduler: () => void wakes++ })
  const planID = f.receipt.planID
  const [a, b] = f.tasks as [(typeof f.tasks)[0], (typeof f.tasks)[0]]
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 3)
  const attempt = f.store.attempts(planID)[0]!
  await f.runtime.command(narrow(planID, a.id, ["src/a/**"]), "owner")
  // The attempt is not executing when the runtime reconciles the instruction (production skip),
  // then the same attempt executes again (as resume does: commands-recovery moves it to preparing).
  const setState = (state: string) =>
    f.store.atomic((db) =>
      db.query("UPDATE runner_attempts SET state=? WHERE id=?").run(state, attempt.id),
    )
  setState("failed")
  await f.runtime.tick()
  const skipped = f.store
    .effects(planID)
    .findLast((item) => item.kind === "scope-instruction" && item.attempt_id === attempt.id)!
  expect(JSON.parse(skipped.receipt!)).toMatchObject({ skipped: true })
  setState("running")
  expect(f.store.effectiveReservationScope(a.id)).toContain("src/**")
  const wakesBefore = wakes
  const renewed = await f.runtime.command(narrow(planID, a.id, ["src/a/**"], "renew"), "owner")
  expect(renewed).toMatchObject({ status: "scope-instruction-renewed", writeScope: ["src/a/**"] })
  // A fresh renewal intent wakes the scheduler, as an amended delivery does.
  expect(wakes).toBe(wakesBefore + 1)
  expect(f.store.effects(planID).find((item) => item.id === skipped.id)!.receipt).toBe(
    skipped.receipt,
  )
  expect(f.store.effectiveReservationScope(a.id)).toContain("src/**")
  await drive(f.runtime, 3)
  expect(f.store.effectiveReservationScope(a.id)).toEqual(["src/a/**"])
  expect([...f.instructions.get(attempt.session_id)!.values()][0]).toContain("narrowed")
  await drive(f.runtime, 2)
  expect(f.store.attempts(planID).map((item) => item.task_id)).toContain(b.id)
  expect(
    await f.runtime.command(narrow(planID, a.id, ["src/a/**"], "nothing-owed"), "owner"),
  ).toMatchObject({ status: "scope-unchanged" })
})

test("an attempt recorded at an alias of the project checkout cannot narrow", async () => {
  const f = fixture(single)
  const planID = f.receipt.planID
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 3)
  const alias = `${f.root}-alias`
  symlinkSync(f.root, alias)
  try {
    f.store.atomic((db) =>
      db.query("UPDATE runner_attempts SET workspace=? WHERE plan_id=?").run(alias, planID),
    )
    await expect(
      f.runtime.command(narrow(planID, f.tasks[0]!.id, ["src/a/**"]), "owner"),
    ).rejects.toThrow("shared checkout")
    expect(f.store.effectiveWriteScope(f.tasks[0]!.id)).toEqual(["src/**"])
  } finally {
    rmSync(alias)
  }
})

/** The Tasks projection's stored reservation for a task (its reservation fingerprint). */
const projectedReservation = (repository: TaskRepository, taskID: string) => {
  const stored = repository.read((db) =>
    db
      .query<{ fp: string }, [string]>(
        "SELECT reservations_fp AS fp FROM task_schedule_state WHERE project_directory=?",
      )
      .get(repository.projectDirectory),
  )
  const set = JSON.parse(stored?.fp || "[]") as [string, boolean, string[]][]
  return set.find(([id]) => id === taskID)?.[2]
}

test("a pending addition after a confirmed narrowing holds only the narrowed reservation, not the released original", async () => {
  const f = fixture(broad)
  const planID = f.receipt.planID
  const [a, b] = f.tasks as [(typeof f.tasks)[0], (typeof f.tasks)[0]]
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 3)
  await f.runtime.command(narrow(planID, a.id, ["src/a/**"]), "owner")
  await drive(f.runtime, 3)
  expect(f.store.effectiveReservationScope(a.id)).toEqual(["src/a/**"])
  expect(f.store.attempts(planID).map((item) => item.task_id)).toContain(b.id)
  const update = f.host.updateInstruction
  f.host.updateInstruction = async (input) => {
    await update(input)
    throw new Error("Native update response lost")
  }
  await f.runtime.command(
    {
      requestID: "add-d",
      planID,
      action: "amend-scope",
      taskID: a.id,
      scopeAdditions: ["src/d/**"],
      reason: "Reviewed disjoint dependency.",
    },
    "owner",
  )
  await drive(f.runtime, 2)
  expect(f.store.effects(planID).at(-1)!.state).toBe("uncertain")
  const held = f.store.effectiveReservationScope(a.id)
  expect(held.sort()).toEqual(["src/a/**", "src/d/**"])
  expect(projectedReservation(f.repository, a.id)?.sort()).toEqual(held)
})

test("an addition while the narrowing itself is undelivered keeps the original reservation held", async () => {
  const f = fixture(single)
  const planID = f.receipt.planID
  const a = f.tasks[0]!
  await f.runtime.command({ requestID: "run", planID, action: "run" }, "owner")
  await drive(f.runtime, 3)
  f.host.updateInstruction = async () => {
    throw new Error("Native update unavailable")
  }
  await f.runtime.command(narrow(planID, a.id, ["src/a/**"]), "owner")
  await drive(f.runtime, 2)
  await f.runtime.command(
    {
      requestID: "add-d",
      planID,
      action: "amend-scope",
      taskID: a.id,
      scopeAdditions: ["src/d/**"],
      reason: "Reviewed disjoint dependency.",
    },
    "owner",
  )
  const held = f.store.effectiveReservationScope(a.id)
  expect(held).toContain("src/**")
  expect(projectedReservation(f.repository, a.id)?.sort()).toEqual(held.sort())
})
