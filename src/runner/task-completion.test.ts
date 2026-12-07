import { expect, test } from "bun:test"
import { drive, fixture, runPlan, useRuntimeFixtureCleanup } from "./runtime.fixture.ts"
import { completionContracts } from "./task-completion.ts"

useRuntimeFixtureCleanup()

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
