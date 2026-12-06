import { expect, test } from "bun:test"
import { economicFixture, nativeMeasurements } from "./economics.fixture.ts"
import { reviseReview, stageReview } from "../../../src/runner/integration-review/store.ts"
import { quoteIndex } from "./prices.fixture.ts"
import { fixture } from "../delivery/fixture.ts"
import { graphSource } from "../../../src/gambits/evaluation/accounting-graph.ts"
import { ownedTaskReviews } from "../../../src/gambits/evaluation/accounting-review.ts"
import type { AttemptRow } from "../../../src/runner/store.ts"

test("review rounds and overlapping graph receipts restore complete effort without double charging", async () => {
  const f = await economicFixture("effort")
  const task = f.attempts[2]!
  const parent = f.runner.plan(task.plan_id)!.owner
  const artifact = task.base_commit
  const review = stageReview(
    f.runner,
    {
      planID: task.plan_id,
      scope: "task",
      taskID: task.task_id,
      taskIDs: [task.task_id],
      artifact,
      targetID: null,
      targetBranch: "main",
      baselineHead: artifact,
      candidateHead: artifact,
      checks: [],
      architectSessionID: parent,
      reason: "Fixture review",
      participants: [{ taskID: task.task_id, attemptID: task.id, artifact, baseCommit: artifact }],
    },
    1,
  ).review
  const session = "owned-review"
  const route = { providerID: "exact", id: "worker", variant: "high" }
  const move = (event: string, fields: Parameters<typeof reviseReview>[3]) =>
    reviseReview(f.runner, review.id, { actor: parent, event, now: 2 }, fields)
  const begin = (round: number) =>
    move(round === 1 ? "started" : "resumed", () => ({
      state: "running",
      round,
      sessionID: session,
      promptID: `review-input-${round}`,
      architectSessionID: parent,
      workspace: f.root,
      model: route,
    }))
  const finish = () => move("stopped", () => ({ state: "stopped" }))
  const summary = () =>
    f.repository.read(
      (db) =>
        JSON.parse(
          db
            .query<{ summary_json: string }, [string]>(
              `SELECT summary_json FROM gambit_evaluations WHERE candidate_id=? ORDER BY sequence DESC LIMIT 1`,
            )
            .get(f.candidate.id)!.summary_json,
        ) as { decision: string; economics: { money: unknown; effort: unknown } },
    )
  const source = (key: string) =>
    f.repository.read((db) =>
      db
        .query<
          {
            money: number | null
            effort: number | null
          },
          [string]
        >(
          `SELECT s.money,s.effort FROM gambit_economic_current c JOIN gambit_economic_sources s
     ON s.sequence=c.sequence WHERE c.operation_key=?`,
        )
        .get(key),
    )
  const graph = (
    id: string,
    startedAt: number,
    endedAt: number,
    exitCode: number,
    pending = false,
  ) =>
    f.repository.atomic((db) =>
      db
        .query(
          `INSERT INTO runner_effects(id,plan_id,kind,state,payload,receipt,fence)
       VALUES(?,?,'graph-verify:fixture',?,?,?,1)
       ON CONFLICT(id) DO UPDATE SET state=excluded.state,receipt=excluded.receipt`,
        )
        .run(
          id,
          task.plan_id,
          pending ? "intended" : "completed",
          JSON.stringify({ workspace: f.root, artifact, participantTaskIDs: [task.task_id] }),
          pending ? null : JSON.stringify({ check: { artifact, startedAt, endedAt, exitCode } }),
        ),
    )

  await f.reconcile()
  expect(summary().decision).toBe("effort-only")
  begin(1)
  graph("graph-first", 100, 110, 1, true)
  await f.reconcile()
  expect(summary().decision).toBe("unresolved")
  expect(source(`graph:${task.task_id}`)).toEqual({ money: 0, effort: null })
  finish() // First review failed to report; its measured cost is still charged.
  begin(2)
  finish()
  graph("graph-first", 100, 110, 1)
  graph("graph-second", 105, 120, 0)
  nativeMeasurements(f.repository, parent, "review-reports", {
    input: 2,
    duration: 4,
    parentID: null,
    reportChildren: [task.session_id, session],
  })
  const measureReview = (inputs: string[], extra: { wrongInput?: boolean; retry?: boolean } = {}) =>
    nativeMeasurements(f.repository, session, inputs[0]!, {
      input: 2,
      duration: 4,
      parentID: parent,
      review: { id: review.id, inputs, ...extra },
      retry: extra.retry,
    })
  const reviewKey = `integration-review:${review.id}:${session}`
  const bothInputs = ["review-input-1", "review-input-2"]
  for (const [inputs, extra] of [
    [["review-input-1"], {}] as const,
    [bothInputs, { wrongInput: true }] as const,
    [bothInputs, { retry: true }] as const,
  ]) {
    measureReview([...inputs], extra)
    await f.reconcile()
    expect(source(reviewKey)).toEqual({ money: null, effort: null })
    expect(summary().decision).toBe("unresolved")
  }
  measureReview(bothInputs)
  await f.reconcile()
  expect(source(reviewKey)).toEqual({ money: 12, effort: 8 })
  expect(source(`graph:${task.task_id}`)).toEqual({ money: 0, effort: 20 })
  expect(summary().decision).toBe("effort-only")

  const missingPrice = quoteIndex()
  for (const pin of missingPrice.pins) pin.rates.completion = null
  f.reprice(missingPrice)
  await f.reconcile()
  expect(source(reviewKey)).toEqual({ money: null, effort: 8 })
  expect(summary()).toMatchObject({ decision: "effort-only", economics: { money: null } })
  graph("graph-late", 800, 10000, 1)
  await f.reconcile()
  expect(summary().decision).toBe("unresolved")
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("candidate")
})

test("shared graph execution allocates once over observed participants; shared review stays unknown", async () => {
  const f = await fixture()
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const original = [await f.taskAndAttempt("graph-a"), await f.taskAndAttempt("graph-b")]
  const taskIDs = original.map((attempt) => {
    const task = f.repository.get(attempt.task_id)!
    const id = crypto.randomUUID()
    f.repository.insert({ ...task, id })
    return id
  })
  const artifact = original[0]!.base_commit
  const proposal = f.repository.get(taskIDs[0]!)!.proposal
  const { planID } = f.runner.submit(
    {
      requestID: "shared-graph",
      objective: "Shared graph",
      baseCommit: artifact,
      nodes: taskIDs.map((taskID) => ({ taskID, revision: 1 })),
      dependencies: [],
      integrationOrder: taskIDs,
      verification: proposal.verification,
      acceptance: proposal.acceptance,
    },
    "owner",
  )
  const attempts = f.repository.atomic((db) =>
    original.map((attempt, i) => {
      const session = `shared-graph-${i}`
      db.query(
        `INSERT INTO runner_attempts
       (id,plan_id,task_id,number,session_id,message_id,workspace,base_commit,policy,state,started_at)
       VALUES(?,?,?,1,?,?, ?,?,?,'running',1)`,
      ).run(
        crypto.randomUUID(),
        planID,
        taskIDs[i]!,
        session,
        `input-${session}`,
        attempt.workspace,
        artifact,
        attempt.policy,
      )
      return db
        .query<AttemptRow, [string]>("SELECT * FROM runner_attempts WHERE session_id=?")
        .get(session)!
    }),
  )
  f.repository.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_effects(id,plan_id,kind,state,payload,receipt,fence)
     VALUES('shared-graph',?,'graph-verify:quality','completed',?,?,1)`,
      )
      .run(
        planID,
        JSON.stringify({ workspace: f.root, artifact, participantTaskIDs: taskIDs }),
        JSON.stringify({ check: { artifact, startedAt: 1, endedAt: 21, exitCode: 0 } }),
      ),
  )
  const effort = () =>
    f.repository.read((db) => taskIDs.map((id) => graphSource(db, id, f.projectKey).value.effort))
  await f.fetch(attempts[0]!)
  expect(effort()).toEqual([null, null])
  await f.fetch(attempts[1]!)
  expect(effort()).toEqual([10, 10])
  f.repository.atomic((db) => {
    for (const attempt of attempts)
      db.query("UPDATE runner_attempts SET state='accepted' WHERE id=?").run(attempt.id)
  })

  const review = stageReview(
    f.runner,
    {
      planID,
      scope: "plan",
      taskID: null,
      taskIDs,
      artifact,
      targetID: null,
      targetBranch: "main",
      baselineHead: artifact,
      candidateHead: artifact,
      checks: [],
      architectSessionID: "owner",
      reason: "Shared work",
      participants: attempts.map((attempt) => ({
        taskID: attempt.task_id,
        attemptID: attempt.id,
        artifact,
        baseCommit: artifact,
      })),
    },
    1,
  ).review
  reviseReview(f.runner, review.id, { actor: "owner", event: "started", now: 2 }, () => ({
    state: "running",
    round: 1,
    sessionID: "shared-auditor",
    promptID: "shared-prompt",
    architectSessionID: "owner",
    workspace: f.root,
    model: { providerID: "exact", id: "worker", variant: "high" },
  }))
  expect(f.repository.read((db) => taskIDs.map((id) => ownedTaskReviews(db, id, f.root)))).toEqual([
    { sessions: [], missing: true },
    { sessions: [], missing: true },
  ])
})
