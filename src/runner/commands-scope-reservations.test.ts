import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { git } from "./artifacts.ts"
import { Dispatch, type DispatchDeps } from "./dispatch.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import { drive, fixture, runPlan, useRuntimeFixtureCleanup } from "./runtime.fixture.ts"

useRuntimeFixtureCleanup()

test("an admitted repair can amend past a waiting preparer, which can preserve committed work then release shared wiring", async () => {
  const options = {
    independent: true,
    commit: true,
    delayed: false,
    taskFiles: [
      { name: "a", path: "a.txt", scope: ["a.txt", "shared.txt"] },
      { name: "b", path: "b.txt", scope: ["b.txt", "shared.txt", "src/tools.ts"] },
    ],
    combinedCheckCommand: "true",
  }
  const f = fixture(options)
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 24)
  expect(f.store.plan(planID)?.state).toBe("accepted")
  const original = f.store.attempts(planID)
  const specs = f.tasks.map((task) => f.repository.get(task.id))
  for (const attempt of original) {
    Object.assign(f.sessions.get(attempt.session_id)!, {
      busy: false,
      pendingInput: false,
      pendingPermissions: 0,
      pendingForms: 0,
      observationUnstable: false,
    })
    await f.runtime.command(
      {
        requestID: `repair-${attempt.id}`,
        planID,
        action: "retained-repair",
        taskID: attempt.task_id,
        attemptID: attempt.id,
        artifact: attempt.artifact!,
        reason: "Continue the original repair.",
      },
      "owner",
    )
  }
  // Hold a's repair open at a native form, like the live amendment request.
  options.delayed = true
  const prompt = f.host.prompt
  f.host.prompt = async (input) => {
    await prompt(input)
    if (input.sessionID === original[0]!.session_id)
      f.sessions.get(input.sessionID)!.pendingForms = 1
  }
  await f.runtime.tick()
  const [a, b] = f.store.attempts(planID)
  expect(a!.state).toBe("running")
  expect(b!.state).toBe("preparing")
  expect(
    f.store
      .effects(planID)
      .some(
        (effect) =>
          effect.attempt_id === b!.id &&
          effect.kind === "prompt" &&
          JSON.parse(effect.payload).messageID === b!.message_id,
      ),
  ).toBe(false)
  // The completed initial prompt is history, not admission of b's reserved repair input.
  expect(
    f.store.effects(planID).filter((e) => e.attempt_id === b!.id && e.kind === "prompt"),
  ).toHaveLength(1)
  const amend = (taskID: string, scopeAdditions: string[], requestID: string) =>
    f.runtime.command(
      {
        requestID,
        planID,
        action: "amend-scope",
        taskID,
        scopeAdditions,
        reason: "Reviewed scope.",
      },
      "owner",
    )
  expect(
    await amend(a!.task_id, ["src/tools.ts", "src/context/index.ts"], "canonical-source"),
  ).toMatchObject({ status: "scope-amended" })

  // Current-main source preserved in b's original worktree must be covered before narrowing.
  const preserved = Array.from({ length: 5 }, (_, i) => `preserved-${i}.ts`)
  for (const path of preserved) writeFileSync(join(b!.workspace, path), "export {}\n")
  git(b!.workspace, ["add", ...preserved])
  git(b!.workspace, ["commit", "-m", "test: preserve current source"])
  const replacement = ["b.txt", ...preserved]
  const narrow = {
    requestID: "release-shared-wiring",
    planID,
    action: "amend-scope",
    taskID: b!.task_id,
    scopeReplacement: replacement,
    reason: "Preserve committed source and release unused wiring.",
  }
  await expect(f.runtime.command(narrow, "owner")).rejects.toThrow("only narrows")
  expect(await amend(b!.task_id, preserved, "preserve-before-narrow")).toMatchObject({
    status: "scope-amended",
  })
  const narrowed = await f.runtime.command(narrow, "owner")
  expect(narrowed).toMatchObject({ status: "scope-narrowed", writeScope: replacement })
  expect(await f.runtime.command(narrow, "owner")).toEqual(narrowed)
  expect(f.sessions.get(a!.session_id)!.pendingForms).toBe(1)
  // Answering the original form remains the existing exit; the amendment neither prompts nor
  // cancels it. With that control answered, the now-disjoint reserved repair can also start.
  f.sessions.get(a!.session_id)!.pendingForms = 0
  await drive(f.runtime, 3)
  expect(f.store.effectiveReservationScope(b!.task_id)).toEqual(replacement)
  expect({
    states: f.store.attempts(planID).map((attempt) => attempt.state),
    reason: f.store.plan(planID)?.reason,
  }).toEqual({ states: ["running", "running"], reason: null })
  expect(
    f.store.attempts(planID).map((attempt) => [attempt.id, attempt.session_id, attempt.workspace]),
  ).toEqual(original.map((attempt) => [attempt.id, attempt.session_id, attempt.workspace]))
  expect(f.tasks.map((task) => f.repository.get(task.id))).toEqual(specs)
})

/** Both workers started disjoint; reserve a fresh, unsent input without deleting old receipts. */
async function preparingPair() {
  const f = fixture({ independent: true, delayed: true })
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 2)
  const [a, b] = f.store.attempts(planID)
  expect(a!.state).toBe("running")
  expect(b!.state).toBe("running")
  f.store.atomic((db) => {
    for (const [attempt, startedAt] of [
      [a!, 1],
      [b!, 2],
    ] as const)
      db.query(
        "UPDATE runner_attempts SET state='preparing',message_id=?,started_at=? WHERE id=?",
      ).run(`next-${attempt.id}`, startedAt, attempt.id)
  })
  const dispatch = new Dispatch({ store: f.store } as RuntimeCore, {} as DispatchDeps)
  const amend = (taskID: string, path: string, requestID: string) =>
    f.runtime.command(
      {
        requestID,
        planID,
        action: "amend-scope",
        taskID,
        scopeAdditions: [path],
        reason: "Reviewed dependency.",
      },
      "owner",
    )
  const allowed = (id: string) =>
    dispatch.preparationAllowed(f.store.attempts(planID).find((attempt) => attempt.id === id)!)
  return { f, planID, a: a!, b: b!, amend, allowed }
}

test("scope amendments and admission agree on ranked unprompted attempts", async () => {
  const { f, planID, a, b, amend, allowed } = await preparingPair()
  const before = f.store.plan(planID)!.version
  await expect(amend(b.task_id, "a.txt", "lower-ranked")).rejects.toThrow(
    "conflicts with active task",
  )
  expect(f.store.plan(planID)!.version).toBe(before)
  expect(f.store.effectiveWriteScope(b.task_id)).toEqual(["b.txt"])
  expect(await amend(a.task_id, "b.txt", "higher-ranked")).toMatchObject({
    status: "scope-amended",
  })
  expect(allowed(a.id)).toBe(true)
  expect(allowed(b.id)).toBe(false)
})

test("amendment ranking follows live cross-plan priority before attempt age", async () => {
  const { f, planID, a, amend, allowed } = await preparingPair()
  const task = f.createTask("priority", "priority.txt")
  const otherPlan = f.store.submit(
    { ...f.inputFor([task]), requestID: "priority-plan", priority: 2 },
    "owner",
  ).planID
  f.store.atomic((db) => {
    db.query("UPDATE runner_plans SET body=json_set(body,'$.priority',8) WHERE id=?").run(planID)
    db.query("UPDATE runner_plans SET state='running' WHERE id=?").run(otherPlan)
    db.query(
      `INSERT INTO runner_attempts(id,plan_id,task_id,number,session_id,message_id,workspace,
         base_commit,artifact,policy,state,started_at)
       VALUES('priority-attempt',?,?,1,'priority-worker','priority-input',?,?,NULL,'{}','preparing',99)`,
    ).run(otherPlan, task.id, join(f.root, "priority-worktree"), f.base)
  })
  await expect(amend(a.task_id, "priority.txt", "lower-priority")).rejects.toThrow(
    "conflicts with active task",
  )
  f.store.atomic((db) =>
    db.query("UPDATE runner_plans SET body=json_set(body,'$.priority',1) WHERE id=?").run(planID),
  )
  expect(await amend(a.task_id, "priority.txt", "now-higher-priority")).toMatchObject({
    status: "scope-amended",
  })
  expect(allowed(a.id)).toBe(true)
  expect(
    new Dispatch({ store: f.store } as RuntimeCore, {} as DispatchDeps).preparationAllowed(
      f.store.attempts(otherPlan)[0]!,
    ),
  ).toBe(false)
})

test.each(["intended", "uncertain", "completed"] as const)(
  "a preparing writer with a current %s prompt cannot be preempted by a higher-ranked amendment",
  async (state) => {
    const { f, planID, a, b, amend, allowed } = await preparingPair()
    f.store.atomic((db) =>
      db
        .query(
          `INSERT INTO runner_effects(id,plan_id,task_id,attempt_id,kind,state,payload,fence)
         VALUES(?,?,?,?,'prompt',?,?,1)`,
        )
        .run(
          `current-${state}`,
          planID,
          b.task_id,
          b.id,
          state,
          JSON.stringify({ messageID: `next-${b.id}` }),
        ),
    )
    await expect(amend(a.task_id, "b.txt", "cannot-preempt")).rejects.toThrow(
      "conflicts with active task",
    )
    // An already-admitted candidate does outrank an unprompted preparer, regardless of age.
    expect(await amend(b.task_id, "a.txt", "admitted-writer")).toMatchObject({
      status: "scope-amended",
    })
    expect(allowed(a.id)).toBe(false)
    expect(allowed(b.id)).toBe(true)
  },
)

test("a failed current prompt is unsent, but running and verifying reservations never yield", async () => {
  const { f, planID, a, b, amend, allowed } = await preparingPair()
  f.store.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_effects(id,plan_id,task_id,attempt_id,kind,state,payload,fence)
       VALUES('failed-current',?,?,?,'prompt','failed',?,1)`,
      )
      .run(planID, b.task_id, b.id, JSON.stringify({ messageID: `next-${b.id}` })),
  )
  expect(await amend(a.task_id, "b.txt", "failed-is-unsent")).toMatchObject({
    status: "scope-amended",
  })
  expect(allowed(a.id)).toBe(true)
  for (const state of ["running", "verifying"]) {
    f.store.atomic((db) =>
      db.query("UPDATE runner_attempts SET state=? WHERE id=?").run(state, b.id),
    )
    await expect(amend(a.task_id, "b.txt/child", state)).rejects.toThrow(
      "conflicts with active task",
    )
    expect(allowed(a.id)).toBe(false)
  }
})

test("unchanged overlap does not veto unrelated additions, but new overlap with an adoption does", async () => {
  const { f, a, b, amend } = await preparingPair()
  await amend(a.task_id, "b.txt", "previously-authorized")
  f.store.atomic((db) => {
    db.query("UPDATE runner_attempts SET state='running' WHERE id=?").run(a.id)
    db.query("UPDATE runner_attempts SET state='running' WHERE id=?").run(b.id)
  })
  expect(await amend(a.task_id, "unrelated.ts", "keep-existing-scope")).toMatchObject({
    status: "scope-amended",
  })
  await expect(amend(a.task_id, "b.txt/child", "new-writer-overlap")).rejects.toThrow(
    "conflicts with active task",
  )
  const adopted = f.createTask("adopted", "b.txt")
  const adoptionPlan = f.store.submit(
    { ...f.inputFor([adopted]), requestID: "adoption-plan" },
    "owner",
  ).planID
  f.store.atomic((db) => {
    db.query("UPDATE runner_attempts SET state='accepted' WHERE id=?").run(b.id)
    db.query(
      `INSERT INTO runner_adoptions(id,plan_id,task_id,request_id,owner,plan_version,task_revision,attempt_id,
         node_state,attempt_state,old_artifact,descendant_commit,target_branch,landing_head,candidate_tree,
         input_fingerprint,environment_identity,reason,combined_artifact,state,created_at,updated_at)
       VALUES('adoption',?,?,'r','owner',1,1,?,'queued','failed','a','b','main','c','t','f','e','r','m','pending',1,1)`,
    ).run(adoptionPlan, adopted.id, b.id)
  })
  expect(await amend(a.task_id, "another.ts", "unrelated-to-adoption")).toMatchObject({
    status: "scope-amended",
  })
  await expect(amend(a.task_id, "b.txt/child", "new-adoption-overlap")).rejects.toThrow(
    "conflicts with descendant adoption",
  )
})

test("shared physical checkout reservations still fence disjoint additions in either direction", async () => {
  const { f, a, b, amend } = await preparingPair()
  for (const shared of [a, b]) {
    f.store.atomic((db) => {
      for (const attempt of [a, b])
        db.query("UPDATE runner_attempts SET state='running',workspace=? WHERE id=?").run(
          attempt.id === shared.id ? f.root : attempt.workspace,
          attempt.id,
        )
    })
    await expect(amend(a.task_id, "disjoint.ts", `shared-${shared.id}`)).rejects.toThrow(
      "conflicts with active task",
    )
  }
  expect(f.store.effectiveWriteScope(a.task_id)).toEqual(["a.txt"])
})
