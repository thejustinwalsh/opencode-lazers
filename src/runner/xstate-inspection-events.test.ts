import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import {
  inspectionEventWatermark,
  readInspectionEvents,
  type InspectionEventCursor,
} from "./xstate-inspection-events.ts"

function database() {
  const db = new Database(":memory:")
  db.exec(`
    CREATE TABLE task_events(
      id INTEGER PRIMARY KEY,
      project_directory TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      event TEXT,
      from_state TEXT,
      to_state TEXT
    );
    CREATE TABLE runner_plans(id TEXT PRIMARY KEY, project_directory TEXT NOT NULL);
    CREATE TABLE runner_transitions(
      id INTEGER PRIMARY KEY,
      plan_id TEXT NOT NULL,
      task_id TEXT,
      event TEXT NOT NULL,
      payload TEXT NOT NULL
    );
  `)
  return db
}

test("watermark is source-specific and empty databases are safe", () => {
  const db = new Database(":memory:")
  expect(inspectionEventWatermark(db)).toEqual({ taskEvents: 0, routedCompletions: 0 })
  db.close()
})

test("reads real task edges with stable task actors and project scope", () => {
  const db = database()
  db.query("INSERT INTO task_events VALUES(?,?,?,?,?,?,?,?)").run(
    1,
    "project-a",
    "plan-a",
    "task-a",
    "transition",
    "DISPATCH",
    "ready",
    "running",
  )
  db.query("INSERT INTO task_events VALUES(?,?,?,?,?,?,?,?)").run(
    2,
    "project-b",
    "plan-b",
    "task-b",
    "transition",
    "DISPATCH",
    "ready",
    "running",
  )
  const result = readInspectionEvents(db, undefined, ["project-a"])
  expect(result.events).toEqual([
    {
      id: "task:plan-a:task-a",
      event: "DISPATCH",
      value: "running",
      context: { planID: "plan-a", taskID: "task-a", from: "ready" },
    },
  ])
  expect(result.cursor.taskEvents).toBe(1)
  db.close()
})

test("deduplicates a shared routed completion and strips authored payload fields", () => {
  const db = database()
  db.query("INSERT INTO runner_plans VALUES(?,?)").run("plan-a", "project-a")
  const payload = JSON.stringify({
    actorID: "completion:attempt-a:input-a",
    eventType: "CHECK_PASSED",
    taskIDs: ["task-a", "task-b"],
    routeState: "awaiting_packet",
    failureCount: 1,
    failureLimit: 5,
    packet: "must not escape",
  })
  db.query("INSERT INTO runner_transitions VALUES(?,?,?,?,?)").run(
    10,
    "plan-a",
    "task-a",
    "ROUTED_COMPLETION_TRANSITION",
    payload,
  )
  db.query("INSERT INTO runner_transitions VALUES(?,?,?,?,?)").run(
    11,
    "plan-a",
    "task-b",
    "ROUTED_COMPLETION_TRANSITION",
    payload,
  )
  const result = readInspectionEvents(db, { taskEvents: 0, routedCompletions: 0 }, ["project-a"])
  expect(result.events).toEqual([
    {
      id: "completion:attempt-a:input-a",
      event: "CHECK_PASSED",
      value: "awaiting_packet",
      context: { taskID: "task-a", failures: 1, failureLimit: 5 },
    },
  ])
  expect(result.cursor.routedCompletions).toBe(10)
  db.close()
})

test("returns a bounded page and reports more without reading unbounded history", () => {
  const db = database()
  const insert = db.query("INSERT INTO task_events VALUES(?,?,?,?,?,?,?,?)")
  for (let id = 1; id <= 501; id++)
    insert.run(id, "project-a", "plan-a", `task-${id}`, "transition", "READY", "queued", "ready")
  const first = readInspectionEvents(db, undefined, ["project-a"])
  expect(first.events).toHaveLength(500)
  expect(first.cursor.taskEvents).toBe(500)
  expect(first.more).toBe(true)
  const second = readInspectionEvents(db, first.cursor as InspectionEventCursor, ["project-a"])
  expect(second.events).toHaveLength(1)
  expect(second.cursor.taskEvents).toBe(501)
  expect(second.more).toBe(false)
  db.close()
})
