import { expect, test } from "bun:test"
import { createInspector, type StatelyInspectionEvent } from "@statelyai/inspect"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { openTaskInspection } from "./xstate-inspection-watch.ts"
import {
  inspectionEnvelope,
  integrationReviewDefinition,
  sanitizeInspectionContext,
  sanitizeInspectionEvent,
  taskPhaseDefinition,
} from "./xstate-inspector.ts"

test("inspection payload strips authored packet and diagnostic values", () => {
  expect(sanitizeInspectionEvent({ type: "SUBMIT_PACKET", packet: "private text" })).toEqual({
    type: "SUBMIT_PACKET",
  })
  expect(
    sanitizeInspectionContext({ failures: 2, failureLimit: 5, packet: "private text" }),
  ).toEqual({
    failures: 2,
    failureLimit: 5,
  })
})

test("inspection exposes the runtime task and integration machines", () => {
  expect(JSON.parse(taskPhaseDefinition).id).toBe("lazers-task-phase")
  expect(JSON.parse(integrationReviewDefinition).id).toBe("lazers-integration-review")
})

test("shared inspector emits its canonical definition and correlates durable events without duplicate actors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lazers-inspector-"))
  const path = join(dir, "tasks.sqlite")
  const db = new Database(path)
  db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, project_directory TEXT);
    CREATE TABLE task_references (task_id TEXT, project_directory TEXT, reference TEXT, sequence INTEGER);
    CREATE TABLE runner_task_phases (task_id TEXT, phase TEXT, operation_id TEXT, session_id TEXT);
    CREATE TABLE runner_transitions (id INTEGER PRIMARY KEY, task_id TEXT, event TEXT, payload TEXT);
    INSERT INTO tasks VALUES ('task-a','project-a');
    INSERT INTO task_references VALUES ('task-a','project-a','PRO-1',1);
    INSERT INTO runner_task_phases VALUES ('task-a','implementation',NULL,NULL);`)
  const events: StatelyInspectionEvent[] = []
  const inspector = createInspector(
    { send: (event) => events.push(event) },
    {
      sanitizeEvent: sanitizeInspectionEvent,
      sanitizeContext: sanitizeInspectionContext,
      serialize: inspectionEnvelope,
    },
  )
  const inspection = openTaskInspection(path, "PRO-1", "project-a")
  try {
    expect(() => openTaskInspection(path, "task-a", "another-project")).toThrow()
    inspection.watch(inspector)
    const actor = events.find((event) => event.type === "@xstate.actor")
    expect(JSON.parse(actor!.definition!).id).toBe("lazers-task-phase")
    expect(actor?.sessionId).toBe("task-phase:task-a")
    expect(actor?.rootId).toBe(actor?.sessionId)
    db.exec(`INSERT INTO runner_transitions VALUES (1,'task-a','VERIFY',NULL);
      UPDATE runner_task_phases SET phase='verification' WHERE task_id='task-a';`)
    await Bun.sleep(320)
    const transition = events.find((event) => event.type === "@xstate.event")
    const snapshot = events.findLast((event) => event.type === "@xstate.snapshot")
    expect(transition?.sessionId).toBe(actor?.sessionId)
    expect(transition?.rootId).toBe(actor?.sessionId)
    expect(snapshot?.sessionId).toBe(actor?.sessionId)
    expect(snapshot?.rootId).toBe(actor?.sessionId)
    expect(snapshot && Reflect.get(snapshot.snapshot, "value")).toBe("verification")
    expect(events.filter((event) => event.type === "@xstate.actor")).toHaveLength(1)
    inspection.close()
    const count = events.length
    db.exec(`INSERT INTO runner_transitions VALUES (2,'task-a','ACCEPT',NULL)`)
    await Bun.sleep(320)
    expect(events).toHaveLength(count)
  } finally {
    inspection.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
