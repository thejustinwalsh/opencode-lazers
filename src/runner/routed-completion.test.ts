import { Database } from "bun:sqlite"
import { createActor } from "xstate"
import { expect, test } from "bun:test"
import {
  advanceRoutedCompletion,
  ensureRoutedCompletionColumns,
  routedCompletionMachine,
  routedCompletionSnapshot,
  type RoutedCompletionEvent,
  type RoutedCompletionState,
} from "./routed-completion.ts"

type Spec = { state: RoutedCompletionState; failures: number; limit: number }

const events: RoutedCompletionEvent[] = [
  { type: "SUBMIT_WORK" },
  { type: "CHECK_FAILED" },
  { type: "CHECK_PASSED" },
  { type: "CHECK_INTERRUPTED" },
  { type: "JEV_INTERRUPTED" },
  { type: "SUBMIT_PACKET" },
  { type: "JEV_ACCEPTED" },
  { type: "JEV_REQUESTED_REVISION" },
  { type: "WORK_EDITED" },
]

/** Independent reference semantics. It deliberately contains no XState calls. */
function specStep(spec: Spec, event: RoutedCompletionEvent): Spec | undefined {
  if (spec.state === "passed" || spec.state === "failed") return undefined
  if (spec.state === "awaiting_work")
    return event.type === "SUBMIT_WORK" ? { ...spec, state: "checking" } : undefined
  if (spec.state === "checking") {
    if (event.type === "CHECK_PASSED") return { ...spec, state: "awaiting_packet" }
    if (event.type === "CHECK_INTERRUPTED" || event.type === "WORK_EDITED")
      return { ...spec, state: "awaiting_work" }
    if (event.type === "CHECK_FAILED") {
      const failures = spec.failures + 1
      return { ...spec, failures, state: failures >= spec.limit ? "failed" : "awaiting_work" }
    }
    return undefined
  }
  if (spec.state === "awaiting_packet") {
    if (event.type === "SUBMIT_PACKET") return { ...spec, state: "judging" }
    return event.type === "WORK_EDITED" ? { ...spec, state: "awaiting_work" } : undefined
  }
  if (event.type === "JEV_ACCEPTED") return { ...spec, state: "passed" }
  if (event.type === "JEV_INTERRUPTED") return { ...spec, state: "awaiting_packet" }
  if (event.type === "WORK_EDITED") return { ...spec, state: "awaiting_work" }
  if (event.type === "JEV_REQUESTED_REVISION") {
    const failures = spec.failures + 1
    return { ...spec, failures, state: failures >= spec.limit ? "passed" : "awaiting_packet" }
  }
  return undefined
}

/** Explore the persisted state space. Each frontier entry carries a shortest witness. */
function checkLimit(limit: number) {
  const initial: Spec = { state: "awaiting_work", failures: 0, limit }
  const actor = createActor(routedCompletionMachine, { input: { failureLimit: limit } })
  expect(actor.getSnapshot().context).toEqual({ failures: 0, failureLimit: limit })
  const queue = [{ spec: initial, path: "" }]
  const seen = new Set<string>()
  for (const { spec, path } of queue) {
    const key = `${spec.state}/${spec.failures}`
    if (seen.has(key)) continue
    seen.add(key)
    const row = { route_state: spec.state, failure_count: spec.failures, failure_limit: limit }
    const snap = routedCompletionSnapshot(row)
    const saved = JSON.parse(JSON.stringify(routedCompletionMachine.getPersistedSnapshot(snap)))
    const restored = createActor(routedCompletionMachine, {
      snapshot: saved,
      input: undefined,
    }).getSnapshot()
    expect(restored.status, path).toBe(
      ["passed", "failed"].includes(spec.state) ? "done" : "active",
    )
    expect([restored.value, restored.context], path).toEqual([
      spec.state,
      { failures: spec.failures, failureLimit: limit },
    ])
    for (const event of events) {
      const witness = `${path} → ${event.type}`
      const expected = specStep(spec, event)
      const advance = () => advanceRoutedCompletion(row, event)
      if (!expected) {
        expect(advance, `limit=${limit}${witness}`).toThrow(
          `Invalid completion transition ${spec.state} → ${event.type}`,
        )
        continue
      }
      expect(advance(), `limit=${limit}${witness}`).toEqual({
        routeState: expected.state,
        failureCount: expected.failures,
        failureLimit: limit,
      })
      queue.push({ spec: expected, path: witness })
    }
  }
  // Four nonterminal stages at counts 0..limit-1, pass at 0..limit, and one mechanical failure endpoint.
  expect(seen.size).toBe(5 * limit + 2)
}

test("every routed completion step follows the shared mechanical and Jev failure budget", () => {
  const initial = routedCompletionSnapshot()
  expect([initial.value, initial.context]).toEqual([
    "awaiting_work",
    { failures: 0, failureLimit: 5 },
  ])
  expect(events.map<string>((event) => event.type).sort()).toEqual(
    [...routedCompletionMachine.events].sort(),
  )
  for (const limit of [1, 2, 3, 5, 8, 32]) checkLimit(limit)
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
