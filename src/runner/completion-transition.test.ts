import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TaskRepository } from "../storage.ts"
import {
  recordCompletionTransition,
  ROUTED_COMPLETION_TRANSITION,
} from "./completion-transition.ts"
import { RunnerStore } from "./store.ts"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

test("records one sanitized completion envelope per task in the real store", () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-completion-transition-"))
  const repository = new TaskRepository(join(root, "tasks.sqlite"), root)
  const store = new RunnerStore(repository)
  cleanups.push(() => {
    repository.close()
    rmSync(root, { recursive: true, force: true })
  })
  const planID = crypto.randomUUID()
  repository.atomic((db) =>
    db
      .query(
        "INSERT INTO runner_plans(id,project_directory,owner,revision,version,state,body) VALUES(?,?,?,?,?,?,?)",
      )
      .run(planID, root, "architect", 1, 1, "running", "{}"),
  )

  expect(
    recordCompletionTransition(
      store,
      planID,
      ["task-1", "task-2", "task-1"],
      "completion:attempt-1:input-1",
      "CHECK_PASSED",
      { routeState: "awaiting_packet", failureCount: 0, failureLimit: 5 },
    ),
  ).toBe(2)
  const rows = repository.read((db) =>
    db
      .query<{ task_id: string; event: string; payload: string }, [string]>(
        "SELECT task_id,event,payload FROM runner_transitions WHERE plan_id=? ORDER BY id",
      )
      .all(planID),
  )
  expect(rows).toHaveLength(2)
  expect(rows.map((row) => row.task_id)).toEqual(["task-1", "task-2"])
  expect(rows.every((row) => row.event === ROUTED_COMPLETION_TRANSITION)).toBe(true)
  expect(JSON.parse(rows[0]!.payload)).toEqual({
    actorID: "completion:attempt-1:input-1",
    eventType: "CHECK_PASSED",
    taskIDs: ["task-1", "task-2"],
    routeState: "awaiting_packet",
    failureCount: 0,
    failureLimit: 5,
  })
})
