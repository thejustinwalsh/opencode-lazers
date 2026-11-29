import { afterEach, expect, test } from "bun:test"
import { TaskScheduleOwner } from "./owner.ts"
import { insertTask, openFixture, submitPlan, type Fixture } from "./fixture.ts"
import { Dispatch, type DispatchDeps } from "../../runner/dispatch.ts"
import type { RuntimeCore } from "../../runner/runtime-core.ts"

const fixtures: Fixture[] = []
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.close()
})

test("queued retained repairs follow live plan priority in admission and the task list", async () => {
  const f = openFixture()
  fixtures.push(f)
  const low = insertTask(f.repository, "low")
  const high = insertTask(f.repository, "high")
  const lowPlan = submitPlan(f, "low", [low], { priority: 8 })
  const highPlan = submitPlan(f, "high", [high], { priority: 2 })
  f.repository.atomic((db) => {
    db.query(
      "UPDATE tasks SET body=json_set(body,'$.proposal.writeScope',json('[\"src/shared/**\"]'))",
    ).run()
    db.query("UPDATE runner_plans SET state='running'").run()
    db.query("UPDATE runner_nodes SET state='ready'").run()
    for (const [id, plan, task, started] of [
      ["low", lowPlan, low, 1],
      ["high", highPlan, high, 2],
    ] as const)
      db.query(
        `INSERT INTO runner_attempts(id,plan_id,task_id,number,session_id,message_id,workspace,base_commit,artifact,policy,state,started_at)
        VALUES(?,?,?,1,?,?,?, ?,NULL,'{}','preparing',?)`,
      ).run(
        id,
        plan,
        task,
        `${id}-worker`,
        `${id}-repair`,
        `/worktrees/${id}`,
        "a".repeat(40),
        started,
      )
  })
  const dispatch = new Dispatch({ store: f.reads.runner } as RuntimeCore, {} as DispatchDeps)
  const admitted = (plan: string) => dispatch.preparationAllowed(f.reads.runner.attempts(plan)[0]!)
  const owner = new TaskScheduleOwner(f.repository)
  const status = async (task: string) => {
    await owner.settle()
    return f.repository.read((db) =>
      db
        .query<{ status: string; blocker_task_ids: string }, [string]>(
          "SELECT status,blocker_task_ids FROM task_schedule WHERE task_id=?",
        )
        .get(task),
    )
  }
  try {
    expect(admitted(highPlan)).toBe(true)
    expect(admitted(lowPlan)).toBe(false)
    expect(await status(high)).toEqual({ status: "ready", blocker_task_ids: "[]" })
    expect(await status(low)).toEqual({
      status: "blocked",
      blocker_task_ids: JSON.stringify([high]),
    })
    // A live priority edit reorders waiting repairs without replacing either attempt.
    f.repository.atomic((db) =>
      db
        .query("UPDATE runner_plans SET body=json_set(body,'$.priority',1) WHERE id=?")
        .run(lowPlan),
    )
    expect(admitted(lowPlan)).toBe(true)
    expect(admitted(highPlan)).toBe(false)
    expect(await status(low)).toEqual({ status: "ready", blocker_task_ids: "[]" })
    // Priority cannot preempt a writer whose current input has already been admitted.
    f.repository.atomic((db) =>
      db
        .query(
          `INSERT INTO runner_effects(id,plan_id,task_id,attempt_id,kind,state,payload,fence)
      VALUES('high-prompt',?,?,'high','prompt','intended',?,1)`,
        )
        .run(highPlan, high, JSON.stringify({ messageID: "high-repair" })),
    )
    expect(admitted(lowPlan)).toBe(false)
    expect(await status(low)).toEqual({
      status: "blocked",
      blocker_task_ids: JSON.stringify([high]),
    })
    expect(admitted(highPlan)).toBe(true)
    expect(await status(high)).toEqual({ status: "ready", blocker_task_ids: "[]" })
    f.repository.atomic((db) =>
      db.query("UPDATE runner_attempts SET state='accepted' WHERE id='high'").run(),
    )
    expect(admitted(lowPlan)).toBe(true)
    expect(await status(low)).toEqual({ status: "ready", blocker_task_ids: "[]" })
  } finally {
    owner.close()
  }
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

test("two queued overlapping retained attempts order like the runtime instead of blocking each other", async () => {
  const fixture = openFixture()
  fixtures.push(fixture)
  const earlier = insertTask(fixture.repository, "earlier")
  const later = insertTask(fixture.repository, "later")
  const planID = submitPlan(fixture, "retained-pair", [earlier, later])
  fixture.repository.atomic((db) => {
    db.query(
      `UPDATE tasks SET body=json_set(body,'$.proposal.writeScope',json('["src/shared/**"]')) WHERE id IN (?,?)`,
    ).run(earlier, later)
    db.query("UPDATE runner_plans SET state='running' WHERE id=?").run(planID)
    db.query("UPDATE runner_nodes SET state='ready' WHERE plan_id=?").run(planID)
    for (const [id, taskID, startedAt] of [
      ["earlier-attempt", earlier, 1],
      ["later-attempt", later, 2],
    ] as const)
      db.query(
        `INSERT INTO runner_attempts(
          id,plan_id,task_id,number,session_id,message_id,workspace,base_commit,artifact,policy,state,started_at
        ) VALUES(?,?,?,1,?,?,?,?,NULL,'{}','preparing',?)`,
      ).run(
        id,
        planID,
        taskID,
        `${id}-worker`,
        `${id}-repair`,
        `/worktrees/${id}`,
        "a".repeat(40),
        startedAt,
      )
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
  // The runtime admits the earlier unprompted attempt first; only the later one waits.
  expect(scheduled(earlier)).toEqual({ status: "ready", blocker_task_ids: "[]" })
  expect(scheduled(later)).toEqual({
    status: "blocked",
    blocker_task_ids: JSON.stringify([earlier]),
  })

  // Once the earlier attempt's prompt is admitted it holds its scope as an ordinary writer.
  fixture.repository.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_effects(id,plan_id,task_id,attempt_id,kind,state,payload,fence)
         VALUES('earlier-prompt',?,?,'earlier-attempt','prompt','completed',?,1)`,
      )
      .run(planID, earlier, JSON.stringify({ messageID: "earlier-attempt-repair" })),
  )
  fixture.repository.atomic((db) =>
    db.query("UPDATE runner_attempts SET state='running' WHERE id='earlier-attempt'").run(),
  )
  await owner.settle()
  expect(scheduled(later)).toEqual({
    status: "blocked",
    blocker_task_ids: JSON.stringify([earlier]),
  })
  owner.close()
})
