import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { installPlanWaitContext } from "./store.ts"
import { registerLifecycleTransitions } from "./lifecycle-machines.ts"
import { planWaitOf } from "./plan-machine.ts"

test("wait-context upgrade preserves plans and each new state decision clears the old wait", () => {
  using db = new Database(":memory:")
  db.exec("CREATE TABLE runner_plans(id TEXT PRIMARY KEY,state TEXT,reason TEXT)")
  db.query("INSERT INTO runner_plans VALUES(?,?,?)").run("p", "blocked", "Retained work")
  installPlanWaitContext(db)
  installPlanWaitContext(db)
  registerLifecycleTransitions(db)
  const read = () =>
    db
      .query<{ state: string; reason: string; wait_context: string | null }, []>(
        "SELECT state,reason,wait_context FROM runner_plans",
      )
      .get()!
  expect(read()).toEqual({ state: "blocked", reason: "Retained work", wait_context: null })
  const wait = { kind: "worker-background", attemptID: "a" } as const
  db.query("UPDATE runner_plans SET wait_context=?").run(JSON.stringify(wait))
  expect(planWaitOf(read().wait_context)).toEqual(wait)
  // Another Architect decision cannot inherit the worker's old recovery instruction.
  db.exec(
    "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'blocked'),reason='Architect decision'",
  )
  expect(read()).toEqual({ state: "blocked", reason: "Architect decision", wait_context: null })
  db.query("UPDATE runner_plans SET wait_context=?").run(JSON.stringify(wait))
  db.exec("UPDATE runner_plans SET state=lz_runner_transition('plan',state,'running')")
  expect(read().wait_context).toBeNull()
})
