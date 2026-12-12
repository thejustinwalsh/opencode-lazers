import { expect, test } from "bun:test"
import { drive, fixture, runPlan, useRuntimeFixtureCleanup } from "./runtime.fixture.ts"
import { settleVerification } from "../../test/runner/verification-driver.ts"
import {
  completionContracts,
  finishSubmissionChecks,
  observeCompletion,
  TaskCompletionInput,
} from "./task-completion.ts"
import { completionCallReply } from "./completion-replay.ts"

useRuntimeFixtureCleanup()

test("completion tool returns its verdict after a transient same-attempt background hold", async () => {
  const f = fixture({
    delayed: true,
    managedCompletion: true,
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  await runPlan(f)
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(f.receipt.planID)[0]!
  const inputID = attempt.message_id
  const assistantID = "assistant"
  const callID = "call"
  f.store.atomic((db) => {
    db.query("UPDATE runner_attempts SET policy=? WHERE id=?").run(
      JSON.stringify({
        ...JSON.parse(attempt.policy),
        agent: "lazers-implementor",
        completionTool: "lz-complete-implementation",
        completionFailureLimit: 5,
        inlineChecks: true,
      }),
      attempt.id,
    )
  })
  f.host.completionInput = async () => ({ inputID, restartInputs: [] })
  const worker = f.sessions.get(attempt.session_id)!
  worker.busy = false
  worker.outcome = "succeeded"
  worker.turn = { inputID, state: "completed" }
  worker.runningShells = 1
  worker.activeChildren = 1

  await f.runtime.tick()
  expect(f.store.plan(f.receipt.planID)?.state).toBe("blocked")
  expect(
    f.store.latestTransition<{ background: unknown }>(
      f.receipt.planID,
      attempt.task_id,
      "WORKER_BACKGROUND_WAIT",
    )?.background,
  ).toMatchObject({ runningShells: 1, activeChildren: 1 })

  const completion = f.runtime.submitTaskResult(
    { summary: "Implemented a", evidence: ["a.txt contains the requested value"] },
    attempt.session_id,
    "lazers-implementor",
    assistantID,
    undefined,
    callID,
  )
  await f.runtime.tick()
  expect(f.store.plan(f.receipt.planID)?.state).toBe("blocked")
  await expect(completion).resolves.toMatchObject({
    status: "failed",
    feedback:
      "Finish pending background work and resolve outstanding permissions or forms before submitting.",
  })
  expect(f.store.attempts(f.receipt.planID)).toHaveLength(1)
  expect(
    f.store.read((db) =>
      db
        .query<{ state: string; failure_count: number; route_state: string }, [string]>(
          "SELECT state,failure_count,route_state FROM runner_task_results WHERE attempt_id=?",
        )
        .get(attempt.id),
    ),
  ).toMatchObject({ state: "rejected", failure_count: 0, route_state: "awaiting_work" })
  expect(
    f.store.effects(f.receipt.planID).filter((effect) => effect.kind.startsWith("verify:")),
  ).toHaveLength(0)

  worker.runningShells = 0
  worker.activeChildren = 0
  await settleVerification(f.runtime)
  expect(f.store.plan(f.receipt.planID)?.state).toBe("running")

  const cancelledCall = f.runtime.submitTaskResult(
    { summary: "Retry after the transient hold", evidence: ["a.txt remains available"] },
    attempt.session_id,
    "lazers-implementor",
    "assistant-2",
    undefined,
    "cancelled-call",
  )
  await f.runtime.command(
    { requestID: "cancel-during-completion-check", planID: f.receipt.planID, action: "cancel" },
    "owner",
  )
  await expect(cancelledCall).rejects.toThrow()
})

test("completion contracts preserve long authored reports and complete evidence", () => {
  const longText = "report detail ".repeat(400)
  const evidence = Array.from({ length: 24 }, (_, index) => `evidence-${index}: ${longText}`)
  const input = {
    summary: longText,
    evidence,
    findings: evidence,
    commitMessage: longText,
    selfEvaluation: {
      worked: longText,
      wentWrong: longText,
      struggled: longText,
      recommendations: longText,
    },
  }
  expect(TaskCompletionInput.safeParse(input).success).toBe(true)
  expect(completionContracts.implementation.safeParse(input).success).toBe(false)
  const result = completionContracts.audit.safeParse(input)
  expect(result.success).toBe(true)
  if (!result.success) return
  if (!("evidence" in result.data) || !("findings" in result.data))
    throw new Error("Expected audit work result")
  expect(result.data.evidence).toHaveLength(evidence.length)
  expect(result.data.findings).toHaveLength(evidence.length)
})

test("a second native restart preserves the final mechanical failure over an older open packet", async () => {
  const f = fixture({ delayed: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  await runPlan(f)
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(f.receipt.planID)[0]!
  const reason = "The required task check failed."
  f.store.atomic((db) => {
    db.query("UPDATE runner_attempts SET policy=? WHERE id=?").run(
      JSON.stringify({
        ...JSON.parse(attempt.policy),
        agent: "lazers-implementor",
        completionTool: "lz-complete-implementation",
        completionFailureLimit: 5,
        inlineChecks: true,
      }),
      attempt.id,
    )
    const receipt = db.query(
      "INSERT INTO runner_task_results(attempt_id,assignment_id,input_id,state,route_state,failure_count,failure_limit,verdict) VALUES(?,?,?,?,?,?,5,?)",
    )
    receipt.run(
      attempt.id,
      attempt.message_id,
      attempt.message_id,
      "submitted",
      "awaiting_packet",
      4,
      null,
    )
    receipt.run(
      attempt.id,
      attempt.message_id,
      "restart-one",
      "rejected",
      "failed",
      5,
      JSON.stringify(reason),
    )
  })
  const turn = { inputID: "restart-two", restartInputs: ["restart-one", attempt.message_id] }
  f.host.completionInput = async () => turn
  expect(
    await f.runtime.submitTaskResult(
      { summary: "Work", evidence: ["a.txt"] },
      attempt.session_id,
      "lazers-implementor",
      "assistant",
      undefined,
      "completion",
    ),
  ).toMatchObject({ status: "failed", failures: 5, feedback: reason })
  f.completeWorker(attempt.session_id)
  f.sessions.get(attempt.session_id)!.turn = { ...turn, state: "completed" }
  await f.runtime.checkIdleSubmission(attempt.session_id)
  await drive(f.runtime, 1)
  expect(f.store.attempt(attempt.id)?.state).toBe("failed")
  expect(
    f.store.read((db) =>
      db
        .query("SELECT input_id FROM runner_task_results WHERE attempt_id=? ORDER BY rowid")
        .all(attempt.id),
    ),
  ).toEqual([{ input_id: attempt.message_id }, { input_id: "restart-one" }])
})

test("a legacy policy without a failure limit still caps deterministic check failures", async () => {
  const f = fixture({ delayed: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  await runPlan(f)
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(f.receipt.planID)[0]!
  const planID = f.receipt.planID
  // A policy admitted before the staged-completion protocol: the completion tool is
  // stamped, but no completionFailureLimit — so the routed machine never counted
  // this attempt's check failures. commitHandoff keeps the ended-turn settlement
  // from rewriting the verdict through the workspace-changed path, so the defense
  // below reaches the failed-route branch with the row state intact.
  const legacyPolicy = JSON.parse(attempt.policy) as Record<string, unknown>
  delete legacyPolicy.completionFailureLimit
  legacyPolicy.completionTool = "lz-complete-implementation"
  legacyPolicy.inlineChecks = true
  legacyPolicy.commitHandoff = true
  f.store.atomic((db) => {
    db.query("UPDATE runner_attempts SET policy=? WHERE id=?").run(
      JSON.stringify(legacyPolicy),
      attempt.id,
    )
    db.query("UPDATE runner_nodes SET state='verifying' WHERE plan_id=? AND task_id=?").run(
      planID,
      attempt.task_id,
    )
    db.query(
      `INSERT INTO runner_task_results(attempt_id,assignment_id,input_id,state,assistant_id)
       VALUES(?,?,'legacy-input','checking','assistant')`,
    ).run(attempt.id, attempt.message_id)
  })
  // The deterministic environment failure that started the loop: the same rejection on
  // every retry, reported by the check as a failed receipt.
  const feedback =
    "Candidate dependency setup failed: Project dependency snapshot links to a shared external resource"
  const row = () =>
    f.store.read((db) =>
      db
        .query<
          { route_state: string; failure_count: number; failure_limit: number; state: string },
          [string]
        >(
          "SELECT route_state,failure_count,failure_limit,state FROM runner_task_results WHERE attempt_id=? AND input_id='legacy-input'",
        )
        .get(attempt.id)!,
    )
  const finish = (callID: string) =>
    f.store.atomic((db) => {
      db.query(
        "UPDATE runner_task_results SET state='checking',call_id=? WHERE attempt_id=? AND input_id='legacy-input'",
      ).run(callID, attempt.id)
      // Each check cycle re-enters the verifying phase: node and attempt return to
      // verifying, and CHECK_FEEDBACK sends them back to running.
      db.query("UPDATE runner_nodes SET state='verifying' WHERE plan_id=? AND task_id=?").run(
        planID,
        attempt.task_id,
      )
      db.query("UPDATE runner_attempts SET state='verifying' WHERE id=?").run(attempt.id)
      const current = f.store.attempts(planID).find((item) => item.id === attempt.id)!
      return finishSubmissionChecks(f.store, db, current, feedback)
    })
  // The first four failures feed back as before: a fixable check may still be repaired.
  for (let i = 1; i <= 4; i++) {
    expect(finish(`call-${i}`)).toBe(true)
    expect(row().failure_count).toBe(i)
    expect(row().route_state).toBe("awaiting_work")
    expect(row().state).toBe("rejected")
    expect(
      f.store.read((db) =>
        completionCallReply(db, {
          operationID: attempt.id,
          inputID: "legacy-input",
          assistantID: "assistant",
          callID: `call-${i}`,
        }),
      ),
    ).toMatchObject({
      status: "failed",
      next: "Fix the failure and call this tool again in this turn.",
    })
  }
  // The fifth deterministic failure is terminal: the route fails, and the worker is
  // told the limit was reached instead of being handed another repair cycle.
  expect(finish("call-5")).toBe(true)
  expect(row().failure_count).toBe(5)
  expect(row().route_state).toBe("failed")
  expect(row().failure_limit).toBe(5)
  expect(
    f.store.read((db) =>
      completionCallReply(db, {
        operationID: attempt.id,
        inputID: "legacy-input",
        assistantID: "assistant",
        callID: "call-5",
      }),
    ),
  ).toMatchObject({
    status: "failed",
    failures: 5,
    next: "The mechanical failure limit was reached. End this turn.",
  })
  // A re-submission against the capped route is refused — mirroring the routed
  // machine's final states, which legacy rows lack. Admitting one would re-arm the
  // failure cap, or produce a row state the settlement cannot consume: a passing
  // check on a failed route.
  expect(() =>
    f.store.atomic((db) =>
      observeCompletion(f.store, db, attempt, "legacy-input", {
        type: "CHECK",
        result: JSON.stringify({ summary: "Fixed it", evidence: ["a.txt"] }),
        assistantID: "assistant",
        callID: "call-6",
      }),
    ),
  ).toThrow(/terminal/)
  expect(row().route_state).toBe("failed")
  expect(row().state).toBe("rejected")
  expect(row().failure_count).toBe(5)
  // Defense in depth: even the row state a passing re-submission would have produced
  // before the refusal must not wedge settlement — failAttempt binds the reason
  // positionally, so a non-text verdict falls back to the route's reason.
  f.store.atomic((db) => {
    db.query(
      "UPDATE runner_task_results SET state='submitted', verdict=? WHERE attempt_id=? AND input_id='legacy-input'",
    ).run(JSON.stringify({ summary: "Fixed it", evidence: ["a.txt"] }), attempt.id)
  })
  // The capped worker ends its turn. The ended turn must settle the attempt through
  // the terminal route — not leave the plan in the remind/hold paths. restartInputs
  // names the assignment so the success is confirmed, as a native restart would.
  const session = f.sessions.get(attempt.session_id)!
  f.completeWorker(attempt.session_id)
  session.turn = {
    inputID: "legacy-input",
    restartInputs: [attempt.message_id],
    state: "completed",
  }
  expect(session.turn).toMatchObject({ inputID: "legacy-input", state: "completed" })
  // The live idle hook runs before the scheduler settles the ended turn: it must not
  // re-remind a capped route (that would re-arm the failure cap on a fresh assignment).
  await f.runtime.checkIdleSubmission(attempt.session_id)
  await drive(f.runtime, 2)
  expect(f.store.attempt(attempt.id)?.state).toBe("failed")
})
