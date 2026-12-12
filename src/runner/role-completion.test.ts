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

test("a completion call may carry the work and its packet together, and the packet waits for passing checks", async () => {
  using db = new Database(":memory:")
  db.exec(
    `CREATE TABLE runner_completion_replies(operation_id TEXT,input_id TEXT,assistant_id TEXT,call_id TEXT,reply TEXT,PRIMARY KEY(operation_id,input_id,assistant_id,call_id))`,
  )
  const repository = {
    atomic: <T>(fn: (db: Database) => T) => db.transaction(() => fn(db)).immediate(),
  }
  const binding = {
    operationID: "combined",
    sessionID: "builder",
    inputID: "first",
    role: "gambitBuilder" as const,
    failureLimit: 5,
  }
  openRoleCompletion(db, binding)
  const packet = {
    worked: "Confirmed the installed XState version and the guard API used in this project.",
    wentWrong: "No unresolved lookup.",
    struggled: "No obstacle.",
    recommendations: "Keep the source link with the candidate.",
  }
  const accept = async () => ({ accepted: true })
  const submit = (
    callID: string,
    submission: { work?: unknown; selfEvaluation?: unknown },
    judge: () => Promise<{ accepted: boolean }>,
  ) =>
    submitRoleCompletion({
      repository,
      key: { ...binding, assistantID: "author", callID },
      sessionID: binding.sessionID,
      role: binding.role,
      validate: (work) => (work ? { data: work } : { error: "Inventory evidence missing." }),
      active: () => true,
      submission,
      judge,
    })
  // A packet submitted before any work spends one failure and is not consumed.
  expect((await submit("packet-first", { selfEvaluation: packet }, accept)).status).toBe("failed")
  expect(readRoleCompletion(db, binding.operationID)).toMatchObject({
    routeState: "awaiting_work",
    failureCount: 1,
    packet: null,
  })
  // A malformed packet with valid work keeps the checked work and asks for the packet again.
  expect(
    (
      await submit(
        "malformed",
        { work: { source: "installed xstate" }, selfEvaluation: { worked: "" } },
        accept,
      )
    ).status,
  ).toBe("need-self-eval-packet")
  expect(readRoleCompletion(db, binding.operationID)).toMatchObject({
    routeState: "awaiting_packet",
    failureCount: 1,
  })
  // Work and a valid packet in one call go straight to the judge.
  expect(
    (
      await submit(
        "combined",
        { work: { source: "installed xstate" }, selfEvaluation: packet },
        accept,
      )
    ).status,
  ).toBe("passed")
  expect(readRoleCompletion(db, binding.operationID)).toMatchObject({
    routeState: "passed",
    failureCount: 1,
    packet,
  })
})

test("a packet the worker submitted with its evidence survives a failed check and is not asked for again", async () => {
  using db = new Database(":memory:")
  db.exec(
    `CREATE TABLE runner_completion_replies(operation_id TEXT,input_id TEXT,assistant_id TEXT,call_id TEXT,reply TEXT,PRIMARY KEY(operation_id,input_id,assistant_id,call_id))`,
  )
  const repository = {
    atomic: <T>(fn: (db: Database) => T) => db.transaction(() => fn(db)).immediate(),
  }
  const binding = {
    operationID: "retained-with-evidence",
    sessionID: "builder",
    inputID: "first",
    role: "gambitBuilder" as const,
    failureLimit: 5,
  }
  openRoleCompletion(db, binding)
  const packet = {
    worked: "Confirmed the installed XState version and the guard API used in this project.",
    wentWrong: "No unresolved lookup.",
    struggled: "No obstacle.",
    recommendations: "Keep the source link with the candidate.",
  }
  const accept = async () => ({ accepted: true })
  let checksFail = true
  const submit = (callID: string, submission: { work?: unknown; selfEvaluation?: unknown }) =>
    submitRoleCompletion({
      repository,
      key: { ...binding, assistantID: "author", callID },
      sessionID: binding.sessionID,
      role: binding.role,
      validate: (work) =>
        work && !checksFail ? { data: work } : { error: "Inventory evidence missing." },
      active: () => true,
      submission,
      judge: accept,
    })
  // The worker follows the instructions: work and packet in one call. The checks fail,
  // the call goes back with its feedback, and the packet is kept, not dropped.
  expect(
    (
      await submit("with-evidence", {
        work: { source: "installed xstate" },
        selfEvaluation: packet,
      })
    ).status,
  ).toBe("failed")
  expect(readRoleCompletion(db, binding.operationID)).toMatchObject({
    routeState: "awaiting_work",
    failureCount: 1,
    packet,
  })
  // The worker fixes the work and does not resubmit the packet: it passes, and the
  // retained packet goes straight to the judge.
  checksFail = false
  expect(
    (await submit("fixed", { work: { source: "installed xstate", fixed: true } })).status,
  ).toBe("passed")
  expect(readRoleCompletion(db, binding.operationID)).toMatchObject({
    routeState: "passed",
    failureCount: 1,
    packet,
  })
})

test("the reminder bound is durable, upgrades old rows, and does not spend the Jev budget", async () => {
  using db = new Database(":memory:")
  db.exec(`
    CREATE TABLE runner_role_completions (
      operationID TEXT PRIMARY KEY, sessionID TEXT NOT NULL, inputID TEXT NOT NULL, role TEXT NOT NULL,
      routeState TEXT NOT NULL, failureCount INTEGER NOT NULL, failureLimit INTEGER NOT NULL,
      work TEXT, packet TEXT, feedback TEXT, score REAL, version INTEGER NOT NULL DEFAULT 0
    );
  `)
  openRoleCompletion(db, {
    operationID: "bounded",
    sessionID: "builder",
    inputID: "first",
    role: "gambitBuilder",
    failureLimit: 5,
  })
  const row = readRoleCompletion(db, "bounded")!
  expect(row.reminderCount).toBe(0)
  row.work = { checked: true }
  db.query(
    "UPDATE runner_role_completions SET routeState='awaiting_packet',work=? WHERE operationID=?",
  ).run(JSON.stringify(row.work), "bounded")

  expect(rebindRoleCompletion(db, "bounded", "first", "reminder")).toBe(true)
  expect(readRoleCompletion(db, "bounded")).toMatchObject({
    inputID: "reminder",
    reminderCount: 1,
    failureCount: 0,
    work: { checked: true },
    routeState: "awaiting_packet",
  })
  expect(rebindRoleCompletion(db, "bounded", "reminder", "replacement")).toBe(false)
  expect(readRoleCompletion(db, "bounded")?.failureCount).toBe(0)
})
