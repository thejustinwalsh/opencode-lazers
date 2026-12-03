import { Database } from "bun:sqlite"
import { createActor } from "xstate"
import { expect, test } from "bun:test"
import {
  ensureRoutedCompletionColumns,
  routedCompletionMachine,
  type RoutedCompletionEvent,
} from "./routed-completion.ts"

test("restart after mechanical feedback preserves the shared cap and its stage-specific verdict", () => {
  for (const lastStage of ["mechanical", "jev"] as const) {
    // The route's configured cap spans both stages, including an edit after Jev feedback.
    const actor = createActor(routedCompletionMachine, { input: { failureLimit: 3 } }).start()
    const first: RoutedCompletionEvent[] = [
      { type: "SUBMIT_WORK" },
      { type: "CHECK_FAILED" },
      { type: "SUBMIT_WORK" },
      { type: "CHECK_PASSED" },
      { type: "SUBMIT_PACKET" },
      { type: "JEV_REQUESTED_REVISION" },
    ]
    for (const event of first) actor.send(event)
    const saved = JSON.parse(JSON.stringify(actor.getPersistedSnapshot()))
    actor.stop()
    const resumed = createActor(routedCompletionMachine, {
      snapshot: saved,
      input: undefined,
    }).start()
    expect(resumed.getSnapshot().value).toBe("awaiting_packet")
    expect(resumed.getSnapshot().context).toEqual({ failures: 2, failureLimit: 3 })
    const last: RoutedCompletionEvent[] =
      lastStage === "mechanical"
        ? [{ type: "WORK_EDITED" }, { type: "SUBMIT_WORK" }, { type: "CHECK_FAILED" }]
        : [{ type: "SUBMIT_PACKET" }, { type: "JEV_REQUESTED_REVISION" }]
    for (const event of last) resumed.send(event)
    const terminal = resumed.getSnapshot()
    expect(terminal.value).toBe(lastStage === "jev" ? "passed" : "failed")
    expect(terminal.context.failures).toBe(3)
    expect(terminal.status).toBe("done")
    resumed.stop()
  }
})

test("completion columns migrate existing result tables and are readable", () => {
  const db = new Database(":memory:")
  db.exec(
    "CREATE TABLE runner_task_results (attempt_id TEXT, assignment_id TEXT, input_id TEXT, state TEXT, result TEXT, assistant_id TEXT, PRIMARY KEY(attempt_id,assignment_id,input_id))",
  )
  db.query(
    "INSERT INTO runner_task_results(attempt_id,assignment_id,input_id,state) VALUES(?,?,?,?)",
  ).run("a", "m", "i", "checking")
  ensureRoutedCompletionColumns(db)
  expect(db.query("SELECT * FROM runner_task_results WHERE attempt_id='a'").get()).toMatchObject({
    route_state: "awaiting_work",
    failure_count: 0,
    failure_limit: 5,
    packet: null,
  })
  ensureRoutedCompletionColumns(db)
  const columns = db
    .query<{ name: string }, []>("PRAGMA table_info(runner_task_results)")
    .all()
    .map((column) => column.name)
  expect(columns).toEqual(
    expect.arrayContaining([
      "route_state",
      "failure_count",
      "failure_limit",
      "packet",
      "jev_feedback",
      "jev_score",
    ]),
  )
  expect(db.query("SELECT state FROM runner_task_results WHERE attempt_id='a'").get()).toEqual({
    state: "checking",
  })
  db.close()
})
