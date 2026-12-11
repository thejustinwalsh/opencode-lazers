import { expect, test } from "bun:test"
import { drive, fixture, runPlan, useRuntimeFixtureCleanup } from "./runtime.fixture.ts"

useRuntimeFixtureCleanup()

test("a managed-completion worker session is still a child of the plan owner", async () => {
  const f = fixture({
    delayed: true,
    taskFiles: [{ name: "a", path: "a.txt" }],
    managedCompletion: true,
  })
  await runPlan(f)
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(f.receipt.planID)[0]!
  // The regression condition: a native dispatch stamps the managed completion tool
  // onto the policy. The session must stay a child of the plan owner regardless —
  // the host hides the composer only for child sessions, and the subagent status
  // bar reads the session's real agent and model from the record.
  expect(JSON.parse(attempt.policy).completionTool).toBeTruthy()
  const session = f.sessions.get(attempt.session_id)!
  expect(session.parentID).toBe(f.store.plan(f.receipt.planID)!.owner)
})
