import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import {
  openRoleCompletion,
  readRoleCompletion,
  rebindRoleCompletion,
  submitRoleCompletion,
} from "./role-completion.ts"
import type { CompletionInvocation } from "./completion-replay.ts"

test("a retained research run cannot accept a late judgment for its previous native input", async () => {
  using db = new Database(":memory:")
  db.exec(
    `CREATE TABLE runner_completion_replies(operation_id TEXT,input_id TEXT,assistant_id TEXT,call_id TEXT,reply TEXT,PRIMARY KEY(operation_id,input_id,assistant_id,call_id))`,
  )
  const repository = {
    atomic: <T>(fn: (db: Database) => T) => db.transaction(() => fn(db)).immediate(),
  }
  const binding = {
    operationID: "research",
    sessionID: "builder",
    inputID: "first",
    role: "gambitBuilder" as const,
    failureLimit: 2,
  }
  openRoleCompletion(db, binding)
  const packet = {
    worked: "Confirmed the installed XState version and the guard API used in this project.",
    wentWrong: "No unresolved lookup.",
    struggled: "No obstacle.",
    recommendations: "Keep the source link with the candidate.",
  }
  const first = Promise.withResolvers<{ accepted: boolean }>()
  const key: CompletionInvocation = { ...binding, assistantID: "author", callID: "mechanical" }
  const submit = (
    inputID: string,
    callID: string,
    submission: { work?: unknown; selfEvaluation?: unknown },
    judge: () => Promise<{ accepted: boolean }>,
  ) =>
    submitRoleCompletion({
      repository,
      key: { ...key, inputID, callID },
      sessionID: binding.sessionID,
      role: binding.role,
      validate: (work) => (work ? { data: work } : { error: "Inventory evidence missing." }),
      active: () => true,
      submission,
      judge,
    })
  const accept = async () => ({ accepted: true })
  await submit("first", "invalid", {}, accept)
  await submit("first", "invalid", {}, accept)
  expect(readRoleCompletion(db, binding.operationID)?.failureCount).toBe(1)
  expect(
    (await submit("first", "work", { work: { source: "installed xstate" } }, accept)).status,
  ).toBe("need-self-eval-packet")
  const outstanding = submit("first", "packet", { selfEvaluation: packet }, () => first.promise)
  expect(rebindRoleCompletion(db, binding.operationID, "first", "retained")).toBe(true)
  first.resolve({ accepted: true })
  await expect(outstanding).rejects.toThrow("outside its assigned role")
  const revise = async () => ({
    accepted: false,
    score: 0.48,
    feedback: "Tie the recommendation to the package version.",
  })
  expect((await submit("retained", "revision", { selfEvaluation: packet }, revise)).status).toBe(
    "passed",
  )
  expect(readRoleCompletion(db, binding.operationID)).toMatchObject({
    inputID: "retained",
    failureCount: 2,
    routeState: "passed",
    packet,
  })
})
