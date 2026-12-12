import { expect, test } from "bun:test"
import { drive, fixture, runPlan, useRuntimeFixtureCleanup } from "./runtime.fixture.ts"
import {
  completionContracts,
  awaitSubmissionChecks,
  finishSubmissionChecks,
  observeCompletion,
} from "./task-completion.ts"
import { completionCallReply, recordCompletionReply } from "./completion-replay.ts"

useRuntimeFixtureCleanup()

test("completion waits on its worker-background hold until this invocation's verdict is recorded", async () => {
  const f = fixture({ delayed: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  await runPlan(f)
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(f.receipt.planID)[0]!
  const inputID = attempt.message_id
  const callKey = {
    operationID: attempt.id,
    inputID,
    assistantID: "assistant",
    callID: "call",
  }
  f.store.atomic((db) => {
    db.query(
      `INSERT INTO runner_task_results(attempt_id,assignment_id,input_id,state,assistant_id,call_id)
       VALUES(?,?,?,'checking',?,?)`,
    ).run(attempt.id, inputID, inputID, callKey.assistantID, callKey.callID)
    db.query("UPDATE runner_plans SET state='blocked',reason=? WHERE id=?").run(
      "Worker has background work",
      f.receipt.planID,
    )
    db.query("UPDATE runner_plans SET wait_context=? WHERE id=?").run(
      JSON.stringify({ kind: "worker-background", attemptID: attempt.id }),
      f.receipt.planID,
    )
  })

  const waiting = awaitSubmissionChecks(
    f.store,
    attempt,
    inputID,
    callKey.assistantID,
    () => false,
    callKey,
  )
  const state = await Promise.race([
    waiting.then((reply) => ({ kind: "reply" as const, reply })),
    new Promise<{ kind: "pending" }>((resolve) =>
      setTimeout(() => resolve({ kind: "pending" }), 20),
    ),
  ])
  expect(state).toEqual({ kind: "pending" })

  const exactReply = {
    status: "failed",
    feedback: "This invocation's checks failed.",
    next: "Fix the failure and call this tool again in this turn.",
  }
  f.store.atomic((db) => {
    db.query(
      "UPDATE runner_task_results SET state='rejected',verdict=? WHERE attempt_id=? AND assignment_id=? AND input_id=?",
    ).run(JSON.stringify(exactReply.feedback), attempt.id, inputID, inputID)
    recordCompletionReply(db, callKey, exactReply)
  })
  await expect(waiting).resolves.toEqual(exactReply)

  f.store.atomic((db) =>
    db.query("UPDATE runner_plans SET wait_context=NULL WHERE id=?").run(f.receipt.planID),
  )
  f.store.atomic((db) =>
    db
      .query("UPDATE runner_task_results SET state='checking',call_id=? WHERE attempt_id=?")
      .run("another-call", attempt.id),
  )
  await expect(
    awaitSubmissionChecks(f.store, attempt, inputID, callKey.assistantID, () => false, {
      ...callKey,
      callID: "another-call",
    }),
  ).rejects.toThrow("background")

  f.store.atomic((db) =>
    db
      .query("UPDATE runner_task_results SET call_id=? WHERE attempt_id=?")
      .run("after-cancel", attempt.id),
  )
  f.store.atomic((db) =>
    db
      .query("UPDATE runner_plans SET state='cancelled',reason=? WHERE id=?")
      .run("Owner cancelled the plan", f.receipt.planID),
  )
  await expect(
    awaitSubmissionChecks(f.store, attempt, inputID, callKey.assistantID, () => false, {
      ...callKey,
      callID: "after-cancel",
    }),
  ).rejects.toThrow("Owner cancelled the plan")

  f.store.atomic((db) => {
    db.query("UPDATE runner_plans SET state='running',reason=NULL WHERE id=?").run(f.receipt.planID)
    db.query("UPDATE runner_task_results SET call_id=? WHERE attempt_id=?").run(
      "after-supersession",
      attempt.id,
    )
    db.query("UPDATE runner_attempts SET message_id=? WHERE id=?").run(
      "replacement-input",
      attempt.id,
    )
  })
  await expect(
    awaitSubmissionChecks(f.store, attempt, inputID, callKey.assistantID, () => false, {
      ...callKey,
      callID: "after-supersession",
    }),
  ).rejects.toThrow("superseded")
})

test("completion contracts preserve long authored reports and complete evidence", () => {
  const longText = "report detail ".repeat(400)
  const evidence = Array.from({ length: 24 }, (_, index) => `evidence-${index}: ${longText}`)
  const result = completionContracts["lz-complete-audit"].safeParse({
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
  })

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
      "lz-complete-implementation",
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
