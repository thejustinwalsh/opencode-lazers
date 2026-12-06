import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { fixture } from "../delivery/fixture.ts"
import { ownedTaskReviews } from "../../../src/gambits/evaluation/accounting-review.ts"
import { RetentionService } from "../../../src/retention/service.ts"
import { asLegacyHistory } from "../../../src/runner/identity.fixture.ts"
import { forgetKeysReady } from "../../../src/runner/identity-read.ts"
import { reviseReview, stageReview } from "../../../src/runner/integration-review/store.ts"
import { INTEGRATION_REVIEW_EVENT } from "../../../src/runner/integration-review/schema.ts"

function captureQueries<T>(work: () => T) {
  const queries: string[] = []
  const original = Database.prototype.query
  Database.prototype.query = function (this: Database, sql: string) {
    queries.push(sql)
    return original.call(this, sql)
  } as typeof original
  try {
    return { result: work(), queries }
  } finally {
    Database.prototype.query = original
  }
}

function foreignTransition(
  db: Database,
  planID: string,
  taskID: string,
  reviewID: string,
  event: string,
  detail: Record<string, unknown>,
) {
  db.query(
    "INSERT INTO runner_transitions(plan_id,task_id,version,event,payload,created_at) VALUES(?,?,1,?,?,?)",
  ).run(
    planID,
    taskID,
    INTEGRATION_REVIEW_EVENT,
    JSON.stringify({ reviewID, event, actor: "foreign", detail }),
    Date.now(),
  )
}

test("owned review rounds retain plan, review, order, session and input identity after key migration", async () => {
  const f = await fixture()
  const attempt = await f.taskAndAttempt("owned-review")
  const foreign = await f.taskAndAttempt("foreign-review")
  f.repository.atomic((db) =>
    db.query("UPDATE runner_attempts SET state='accepted' WHERE id=?").run(attempt.id),
  )
  const parent = "review-owner"
  const route = { providerID: "exact", id: "reviewer", variant: "high" }
  const review = stageReview(
    f.runner,
    {
      planID: attempt.plan_id,
      scope: "task",
      taskID: attempt.task_id,
      taskIDs: [attempt.task_id],
      artifact: attempt.base_commit,
      targetID: null,
      targetBranch: "main",
      baselineHead: attempt.base_commit,
      candidateHead: attempt.base_commit,
      checks: [],
      architectSessionID: parent,
      reason: "Identity history fixture",
      participants: [
        {
          taskID: attempt.task_id,
          attemptID: attempt.id,
          artifact: attempt.base_commit,
          baseCommit: attempt.base_commit,
        },
      ],
    },
    1,
  ).review
  const revise = (event: string, now: number, change: Parameters<typeof reviseReview>[3]) =>
    reviseReview(f.runner, review.id, { actor: parent, event, now }, change)
  const round = (number: number, sessionID: string, promptID: string) =>
    revise(number === 1 ? "started" : "resumed", number * 10, () => ({
      state: "running",
      round: number,
      sessionID,
      promptID,
      architectSessionID: parent,
      model: route,
    }))
  round(1, "review-session-1", "review-input-1")
  revise("worktree-ready", 11, () => ({ workspace: f.root }))
  round(2, "review-session-2", "review-input-2")
  revise("worktree-ready", 21, () => ({ workspace: f.root }))

  f.repository.atomic((db) => {
    foreignTransition(db, foreign.plan_id, attempt.task_id, review.id, "started", {
      round: 3,
      architectSessionID: parent,
      sessionID: "foreign-session",
      promptID: "foreign-input",
      workspace: f.root,
      model: route,
    })
    foreignTransition(db, attempt.plan_id, attempt.task_id, "other-review", "started", {
      round: 3,
      architectSessionID: parent,
      sessionID: "other-review-session",
      promptID: "other-review-input",
      workspace: f.root,
      model: route,
    })
    foreignTransition(db, attempt.plan_id, attempt.task_id, review.id, "stopped", {
      round: 3,
    })
  })

  const read = () =>
    captureQueries(() => f.repository.read((db) => ownedTaskReviews(db, attempt.task_id, f.root)))
  const shape = (result: ReturnType<typeof read>["result"]) => ({
    missing: result.missing,
    sessions: result.sessions.map(({ parent: owner, operation }) => ({
      parent: owner,
      id: operation.id,
      sessionID: operation.sessionID,
      inputID: operation.inputID,
      directory: operation.directory,
      inputs: operation.integrationReview?.inputs,
    })),
  })

  asLegacyHistory(f.repository)
  const legacy = read()
  const roundsQuery = legacy.queries.find((sql) =>
    sql.startsWith("SELECT payload FROM runner_transitions"),
  )!
  expect(roundsQuery).toContain("WHERE plan_id=? AND event=?")
  expect(roundsQuery).toContain("json_extract(payload,'$.reviewID')=?")
  expect(roundsQuery).toContain(
    "json_extract(payload,'$.event') IN ('started','resumed','worktree-ready')",
  )
  expect(roundsQuery).toContain("ORDER BY id LIMIT 65")
  expect(shape(legacy.result)).toEqual({
    missing: false,
    sessions: [
      {
        parent,
        id: `integration-review:${review.id}:review-session-1`,
        sessionID: "review-session-1",
        inputID: "review-input-1",
        directory: f.root,
        inputs: [
          {
            id: "review-input-1",
            route: { providerID: "exact", modelID: "reviewer", variant: "high" },
          },
        ],
      },
      {
        parent,
        id: `integration-review:${review.id}:review-session-2`,
        sessionID: "review-session-2",
        inputID: "review-input-2",
        directory: f.root,
        inputs: [
          {
            id: "review-input-2",
            route: { providerID: "exact", modelID: "reviewer", variant: "high" },
          },
        ],
      },
    ],
  })

  await new RetentionService({ repository: f.repository, host: {} as never }).backfillKeys(30_000)
  forgetKeysReady(f.repository.read((db) => db))
  const keyed = read()
  const keyedRoundsQuery = keyed.queries.find((sql) =>
    sql.startsWith("SELECT payload FROM runner_transitions"),
  )!
  expect(keyedRoundsQuery).toContain("plan_n=(SELECT n FROM lazers_plan_keys WHERE plan_id=?)")
  expect(keyedRoundsQuery).toContain("AND event=?")
  expect(keyedRoundsQuery).toContain("json_extract(payload,'$.reviewID')=?")
  expect(keyedRoundsQuery).toContain("ORDER BY id LIMIT 65")
  expect(shape(keyed.result)).toEqual(shape(legacy.result))
})
