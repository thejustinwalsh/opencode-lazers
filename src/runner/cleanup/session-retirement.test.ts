import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import {
  fixture,
  runPlan,
  drive,
  reopenRuntime,
  useRuntimeFixtureCleanup,
} from "../runtime.fixture.ts"
import { installSessionRetirement } from "./session-retirement.ts"

useRuntimeFixtureCleanup()

test("an upgraded integrated plan archives its idle worker after the checkout is gone and retries a held sibling after restart", async () => {
  let now = Date.now()
  const f = fixture({ now: () => now, independent: true, commit: true })
  await runPlan(f)
  await drive(f.runtime)
  const plan = f.receipt.planID
  const attempts = f.store.attempts(plan)
  expect(attempts).toHaveLength(2)
  const [held, ready] = attempts.toSorted((a, b) => a.id.localeCompare(b.id))
  if (!held || !ready) throw new Error("Two attempts are required")
  f.store.atomic((db) => {
    db.exec(
      "DROP TRIGGER runner_session_retire_on_integration; DROP TABLE runner_session_retirements; DELETE FROM schema_modules WHERE module='worker-session-retirement'",
    )
    db.query("UPDATE runner_plans SET state='integrated' WHERE id=?").run(plan)
    db.query("UPDATE runner_attempts SET state='failed' WHERE id=?").run(held.id)
    db.query("UPDATE runner_attempts SET state='exhausted' WHERE id=?").run(ready.id)
    db.query(
      "UPDATE runner_task_phases SET phase='available',session_id=NULL,operation_id=NULL WHERE plan_id=?",
    ).run(plan)
  })
  for (const attempt of attempts) {
    await f.host.removeWorktree(attempt.workspace)
    expect(existsSync(attempt.workspace)).toBe(false)
  }
  const updates: string[] = []
  let busy = true
  f.host.retireIntegratedWorker = async (input) => {
    expect(input.stillRetired?.()).toBe(true)
    if (input.sessionID === held.session_id && busy)
      throw new Error("Worker has a pending question")
    updates.push(input.sessionID)
    f.sessions.get(input.sessionID)!.archived = true
  }
  installSessionRetirement(f.repository)
  await drive(f.runtime, 2)
  expect(updates).toEqual([ready.session_id])
  const restarted = reopenRuntime(f)
  await drive(restarted.runtime, 2)
  expect(updates).toEqual([ready.session_id])
  busy = false
  now += 60_001
  await drive(restarted.runtime, 2)
  expect(updates).toEqual([ready.session_id, held.session_id])
  expect(f.sessions.get("owner")?.archived).toBe(false)
})
