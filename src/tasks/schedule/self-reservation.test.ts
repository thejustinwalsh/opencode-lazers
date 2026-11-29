import { afterEach, expect, test } from "bun:test"
import { TaskScheduleOwner } from "./owner.ts"
import { insertTask, openFixture, submitPlan, type Fixture } from "./fixture.ts"

const fixtures: Fixture[] = []
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.close()
})

test("a ready retained task ignores its own live attempt but keeps a competing writer blocker", async () => {
  const fixture = openFixture()
  fixtures.push(fixture)
  const retained = insertTask(fixture.repository, "retained")
  const retainedPlan = submitPlan(fixture, "retained", [retained])
  fixture.repository.atomic((db) => {
    db.query("UPDATE runner_plans SET state='running' WHERE id=?").run(retainedPlan)
    db.query("UPDATE runner_nodes SET state='ready' WHERE plan_id=? AND task_id=?").run(
      retainedPlan,
      retained,
    )
    db.query(
      `INSERT INTO runner_attempts(
        id,plan_id,task_id,number,session_id,message_id,workspace,base_commit,artifact,policy,state,started_at
      ) VALUES('retained-attempt',?,?,1,'worker','message','/project',?,NULL,'{}','running',1)`,
    ).run(retainedPlan, retained, "a".repeat(40))
  })

  const owner = new TaskScheduleOwner(fixture.repository)
  await owner.settle()
  const scheduled = (taskID: string) =>
    fixture.repository.read((db) =>
      db
        .query<{ status: string; blocker_task_ids: string }, [string]>(
          "SELECT status,blocker_task_ids FROM task_schedule WHERE task_id=?",
        )
        .get(taskID),
    )
  expect(scheduled(retained)).toEqual({ status: "ready", blocker_task_ids: "[]" })

  const competing = insertTask(fixture.repository, "competing")
  const competingPlan = submitPlan(fixture, "competing", [competing])
  fixture.repository.atomic((db) => {
    db.query("UPDATE runner_plans SET state='running' WHERE id=?").run(competingPlan)
    db.query("UPDATE runner_nodes SET state='running' WHERE plan_id=? AND task_id=?").run(
      competingPlan,
      competing,
    )
    db.query(
      `INSERT INTO runner_attempts(
        id,plan_id,task_id,number,session_id,message_id,workspace,base_commit,artifact,policy,state,started_at
      ) VALUES('competing-attempt',?,?,1,'worker-2','message-2','/project',?,NULL,'{}','running',2)`,
    ).run(competingPlan, competing, "a".repeat(40))
  })
  await owner.settle()
  expect(scheduled(retained)).toEqual({
    status: "blocked",
    blocker_task_ids: JSON.stringify([competing]),
  })
  owner.close()
})
