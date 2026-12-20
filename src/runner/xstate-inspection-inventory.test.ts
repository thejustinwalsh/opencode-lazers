import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import {
  INSPECTION_INSTANCE_LIMIT,
  inspectionDefinitions,
  inspectionTables,
  readInspectionInstances,
} from "./xstate-inspection-inventory.ts"

test("inspection definitions come from every canonical runtime machine", () => {
  const definitions = inspectionDefinitions()
  const ids = definitions.map(({ id }) => id)
  expect(new Set(ids).size).toBe(ids.length)
  expect(ids).toContain("lazers-task")
  expect(ids).toContain("lazers-task-phase")
  expect(ids).toContain("lazers-routed-completion")
  expect(ids).toContain("lazers-integration-review")
  expect(ids).toContain("runner-publication")
  expect(definitions.every(({ config }) => config && typeof config === "object")).toBe(true)
})

test("inventory reads current project actors and never leaks another project", () => {
  const db = new Database(":memory:")
  db.exec(`
    CREATE TABLE runner_plans (id TEXT, project_directory TEXT, state TEXT);
    CREATE TABLE runner_nodes (plan_id TEXT, task_id TEXT, state TEXT);
    CREATE TABLE runner_attempts (id TEXT, plan_id TEXT, project_directory TEXT, task_id TEXT, state TEXT, session_id TEXT, policy TEXT);
    CREATE TABLE runner_task_phases (task_id TEXT, plan_id TEXT, phase TEXT, operation_id TEXT, session_id TEXT);
    CREATE TABLE runner_task_results (attempt_id TEXT, assignment_id TEXT, input_id TEXT, state TEXT, route_state TEXT, failure_count INTEGER, failure_limit INTEGER);
    CREATE TABLE runner_integration_reviews (id TEXT, project_directory TEXT, state TEXT, task_id TEXT, session_id TEXT, updated_at INTEGER, round INTEGER, completion_json TEXT);
    CREATE TABLE runner_retained_verifications (id TEXT, project_directory TEXT, task_id TEXT, state TEXT, payload TEXT);
    INSERT INTO runner_plans VALUES ('plan-a','/project-a','running'),('plan-b','/project-b','accepted');
    INSERT INTO runner_nodes VALUES ('plan-a','task-a','running'),('plan-b','task-b','accepted');
    INSERT INTO runner_attempts VALUES ('attempt-a','plan-a','/project-a','task-a','running','session-a','{"completionFailureLimit":5}'),('attempt-b','plan-b','/project-b','task-b','accepted','session-b','{"completionFailureLimit":5}'),('attempt-old','plan-a','/project-a','task-a','running','session-old','{}');
    INSERT INTO runner_task_phases VALUES ('task-a','plan-a','implementation','attempt-a','session-a'),('task-b','plan-b','available',NULL,NULL);
    INSERT INTO runner_task_results VALUES ('attempt-a','assignment-a','input-a','submitted','awaiting_packet',2,5),('attempt-b','assignment-b','input-b','complete','passed',0,5),('attempt-old','assignment-old','input-old','awaiting','awaiting_work',0,5);
    INSERT INTO runner_integration_reviews VALUES ('review-a','/project-a','running','task-a','session-a',2,1,'{"routeState":"checking","failureCount":0,"failureLimit":5}'),('review-b','/project-b','landed','task-b','session-b',3,1,NULL);
    INSERT INTO runner_retained_verifications VALUES ('retained-a','/project-a','task-a','task-checks','{"taskWorkspaceState":"owned","combinedWorkspaceState":"reserved","cleanupState":"pending"}');
  `)
  try {
    const instances = readInspectionInstances(db, "/project-a")
    expect(instances.map(({ id }) => id)).toEqual(
      expect.arrayContaining([
        "plan:plan-a",
        "task:plan-a:task-a",
        "attempt:attempt-a",
        "task-phase:task-a",
        "completion:attempt-a:input-a",
        "integration:review-a",
        "integration-completion:review-a:1",
        "task-completion:attempt-a:assignment-a:input-a",
        "task-completion:attempt-old:assignment-old:input-old",
        "retained-workspace:retained-a:task",
        "retained-workspace:retained-a:combined",
      ]),
    )
    expect(
      instances.some(
        ({ id }) => id.includes("plan-b") || id.includes("task-b") || id.includes("review-b"),
      ),
    ).toBe(false)
    expect(instances.find(({ id }) => id === "completion:attempt-a:input-a")).toMatchObject({
      machineID: "lazers-routed-completion",
      value: "awaiting_packet",
      context: {
        attemptID: "attempt-a",
        taskID: "task-a",
        inputID: "input-a",
        failures: 2,
        failureLimit: 5,
      },
    })
    expect(instances.some(({ id }) => id === "completion:attempt-old:input-old")).toBe(false)
    const definitions = new Map(
      inspectionDefinitions().map((definition) => [
        definition.id,
        definition.config as { states?: Record<string, unknown> },
      ]),
    )
    expect(
      instances.every((instance) =>
        Object.hasOwn(definitions.get(instance.machineID)?.states ?? {}, instance.value),
      ),
    ).toBe(true)
    expect(instances.some(({ machineID }) => machineID === "runner-publication")).toBe(false)
    expect(instances.length).toBeLessThanOrEqual(INSPECTION_INSTANCE_LIMIT)
    expect(inspectionTables.has("runner_task_phases")).toBe(true)
  } finally {
    db.close()
  }
})

test("inventory maps planning, gambits, discussions, capacity, projections, and identity rows", () => {
  const db = new Database(":memory:")
  db.exec(`
    CREATE TABLE lazers_project_paths (key TEXT, path TEXT);
    CREATE TABLE planning_plannings (id TEXT, project_directory TEXT, state TEXT, updated_at INTEGER);
    CREATE TABLE planning_reviews (id TEXT, planning_id TEXT);
    CREATE TABLE planning_runs (id TEXT, review_id TEXT, state TEXT, started_at INTEGER);
    CREATE TABLE gambit_builder_runs (id TEXT, project_key TEXT, state TEXT, updated_at INTEGER);
    CREATE TABLE gambit_candidates (id TEXT, project_key TEXT, state TEXT, run_id TEXT, created_at INTEGER);
    CREATE TABLE code_review_discussion_threads (project_directory TEXT, thread_id TEXT, task_id TEXT, state TEXT, updated_at INTEGER);
    CREATE TABLE delegated_agent_admissions (id TEXT, project_directory TEXT, state TEXT, task_id TEXT, plan_id TEXT, updated_at INTEGER);
    CREATE TABLE projection_state (id INTEGER, name TEXT, scope TEXT, state TEXT, updated_at INTEGER);
    CREATE TABLE lazers_key_backfill (table_name TEXT, state TEXT);
    INSERT INTO lazers_project_paths VALUES ('project-a','/project-a');
    INSERT INTO planning_plannings VALUES ('planning-a','/project-a','ready',1);
    INSERT INTO planning_reviews VALUES ('review-a','planning-a');
    INSERT INTO planning_runs VALUES ('planning-run-a','review-a','running',1);
    INSERT INTO gambit_builder_runs VALUES ('gambit-run-a','project-a','queued',1);
    INSERT INTO gambit_candidates VALUES ('candidate-a','project-a','active','gambit-run-a',1);
    INSERT INTO code_review_discussion_threads VALUES ('/project-a','thread-a','task-a','open',1);
    INSERT INTO delegated_agent_admissions VALUES ('admission-a','/project-a','queued','task-a','plan-a',1);
    INSERT INTO projection_state VALUES (1,'tasks','', 'ready',1),(2,'project-tasks','/project-a','backfilling',2);
    INSERT INTO lazers_key_backfill VALUES ('runner_progress','keyed');
  `)
  try {
    const ids = readInspectionInstances(db, "/project-a").map(({ id }) => id)
    expect(ids).toEqual(
      expect.arrayContaining([
        "planning:planning-a",
        "planning-run:planning-run-a",
        "gambit-run:gambit-run-a",
        "gambit-revision:candidate-a",
        "discussion:thread-a",
        "admission:admission-a",
        "projection:tasks:global",
        "projection:project-tasks:0f9abb2cb4fbd8af",
        "identity-keys:runner_progress",
      ]),
    )
  } finally {
    db.close()
  }
})
