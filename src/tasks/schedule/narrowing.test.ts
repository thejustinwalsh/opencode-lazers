import { afterEach, expect, test } from "bun:test"
import { installTaskScheduleSchema } from "./schema.ts"
import { backfillPage } from "./backfill.ts"
import { insertTask, openFixture, submitPlan } from "./fixture.ts"
import type { Fixture } from "./fixture.ts"

const fixtures: Fixture[] = []
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.close()
})

const row = (f: Fixture, taskID: string) =>
  f.repository.read((db) =>
    db
      .query<Record<string, unknown>, [string]>("SELECT * FROM task_schedule WHERE task_id=?")
      .get(taskID),
  )

/** The stored row equals what a full rebuild derives. */
function rebuilt(f: Fixture, taskID: string) {
  const before = row(f, taskID)
  f.repository.atomic((db) => {
    installTaskScheduleSchema(db)
    while (!backfillPage(db, f.repository.projectDirectory, 50).done);
  })
  expect(row(f, taskID)).toEqual(before)
  return before
}

test("a narrowing's held reservation blocks in the projection until its scope instruction completes, like the runtime", () => {
  const f = openFixture()
  fixtures.push(f)
  const broad = insertTask(f.repository, "wide")
  const other = insertTask(f.repository, "wide/b")
  const holder = submitPlan(f, "holder", [broad])
  const candidate = submitPlan(f, "candidate", [other])
  const effectID = "narrowing-effect"
  f.repository.atomic((db) => {
    db.query(
      "UPDATE runner_plans SET state='running',body=json_set(body,'$.workspaceMode','isolated')",
    ).run()
    db.query(
      `INSERT INTO runner_attempts(id,plan_id,task_id,number,session_id,message_id,workspace,base_commit,artifact,policy,state,started_at)
       VALUES('attempt',?,?,1,'worker','m','/worktree',?,NULL,'{}','running',1)`,
    ).run(holder, broad, "a".repeat(40))
    db.query("INSERT INTO runner_effects VALUES(?,?,?,?,?,'intended',?,NULL,0)").run(
      effectID,
      holder,
      broad,
      "attempt",
      "scope-instruction",
      "{}",
    )
    db.query(
      "INSERT INTO runner_transitions(plan_id,task_id,version,event,payload,created_at) VALUES(?,?,1,'SCOPE_AMENDED',?,2)",
    ).run(
      holder,
      broad,
      JSON.stringify({
        writeScope: ["src/wide/a/**"],
        baseline: ["src/wide/a/**"],
        narrowing: { reservation: ["src/wide/**"], effectIDs: [effectID] },
      }),
    )
  })
  const runner = f.reads.runner
  expect(runner.effectiveReservationScope(broad)).toEqual(["src/wide/a/**", "src/wide/**"])
  expect(String(rebuilt(f, other)?.reason)).toContain("write scope")
  f.repository.atomic((db) => {
    db.query("UPDATE runner_effects SET state='completed' WHERE id=?").run(effectID)
    db.query(
      "INSERT INTO runner_transitions(plan_id,task_id,version,event,payload,created_at) VALUES(?,?,1,'EFFECT_COMPLETED',?,3)",
    ).run(holder, broad, JSON.stringify({ effectID, kind: "scope-instruction" }))
  })
  expect(runner.effectiveReservationScope(broad)).toEqual(["src/wide/a/**"])
  expect(String(rebuilt(f, other)?.reason ?? "")).not.toContain("write scope")
  expect(candidate).toBeTruthy()
})
