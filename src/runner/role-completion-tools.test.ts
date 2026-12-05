import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { openRoleCompletion, submitRoleCompletion } from "./role-completion.ts"
import {
  registerResearchCompletion,
  resolveRoleCompletionBinding,
} from "./role-completion-tools.ts"

function repository(db: Database) {
  return {
    read: <T>(read: (database: Database) => T) => read(db),
    atomic: <T>(write: (database: Database) => T) => db.transaction(() => write(db)).immediate(),
  }
}

test("native restart ancestry resolves the bound research operation exactly once", () => {
  using db = new Database(":memory:")
  const repo = repository(db)
  openRoleCompletion(db, {
    operationID: "research",
    sessionID: "session",
    inputID: "original",
    role: "gambitBuilder",
  })

  expect(
    resolveRoleCompletionBinding(
      repo,
      { inputID: "restart", restartInputs: ["original"] },
      "session",
      "gambitBuilder",
    ),
  ).toEqual({ operationID: "research", inputID: "original" })
  expect(
    resolveRoleCompletionBinding(
      repo,
      { inputID: "unrelated", restartInputs: [] },
      "session",
      "gambitBuilder",
    ),
  ).toBeUndefined()
  expect(
    resolveRoleCompletionBinding(
      repo,
      { inputID: "restart", restartInputs: ["original"] },
      "other-session",
      "gambitBuilder",
    ),
  ).toBeUndefined()
})

test("a current input wins over an older restart ancestor", () => {
  using db = new Database(":memory:")
  const repo = repository(db)
  openRoleCompletion(db, {
    operationID: "old",
    sessionID: "session",
    inputID: "original",
    role: "gambitBuilder",
  })
  openRoleCompletion(db, {
    operationID: "current",
    sessionID: "session",
    inputID: "current-input",
    role: "gambitBuilder",
  })

  expect(
    resolveRoleCompletionBinding(
      repo,
      { inputID: "current-input", restartInputs: ["original"] },
      "session",
      "gambitBuilder",
    ),
  ).toEqual({ operationID: "current", inputID: "current-input" })
})

test("registered Gambit completion accepts a verified restart and discards a superseded Jev reply", async () => {
  using db = new Database(":memory:")
  db.exec(
    `CREATE TABLE runner_completion_replies(operation_id TEXT,input_id TEXT,assistant_id TEXT,call_id TEXT,reply TEXT,PRIMARY KEY(operation_id,input_id,assistant_id,call_id))`,
  )
  const repo = repository(db)
  openRoleCompletion(db, {
    operationID: "research",
    sessionID: "session",
    inputID: "original",
    role: "gambitBuilder",
  })
  let native = { inputID: "restart", restartInputs: ["original"] }
  let definition: { name?: string; execute: (input: unknown, call: unknown) => unknown } | undefined
  const host = {
    completionInput: async () => native,
  }
  const judgeWait = Promise.withResolvers<{ accepted: boolean; score: number }>()
  const gambits = {
    submitCompletion: (input: {
      key: { operationID: string; inputID: string; assistantID: string; callID: string }
      sessionID: string
      submission: { work?: unknown; selfEvaluation?: unknown }
      judge: (value: unknown) => Promise<{ accepted: boolean; score?: number }>
      currentInput?: () => Promise<string | undefined>
      signal: AbortSignal
    }) =>
      submitRoleCompletion({
        repository: repo,
        key: input.key,
        sessionID: input.sessionID,
        role: "gambitBuilder",
        submission: input.submission,
        judge: input.judge,
        currentInput: input.currentInput,
        signal: input.signal,
        active: () => true,
        validate: (work) => ({ data: work }),
      }),
    checkIdleSubmission: async () => undefined,
  }
  const ctx = {
    tool: {
      transform: (transform: (editor: { add: (tool: typeof definition) => void }) => void) =>
        Effect.sync(() =>
          transform({
            add: (tool) => {
              if (tool?.name === "lz-complete-gambit-builder") definition = tool
            },
          }),
        ),
    },
    permission: { assert: () => Effect.succeed(undefined) },
    session: { hook: () => Effect.succeed(undefined) },
  }
  await Effect.runPromise(
    Effect.scoped(
      registerResearchCompletion(
        ctx as never,
        repo as never,
        host as never,
        gambits as never,
        { checkIdleSubmission: async () => undefined },
        async () => judgeWait.promise,
      ),
    ),
  )
  if (!definition) throw new Error("Gambit completion tool was not registered")
  const call = (id: string, input: unknown) =>
    Effect.runPromise(
      definition!.execute(input, {
        agent: "gambit-builder",
        sessionID: "session",
        messageID: "assistant",
        id,
      }) as Effect.Effect<unknown>,
    )

  const workResult = await call("work", { work: { candidates: [] } })
  expect(workResult).toMatchObject({
    content: expect.stringContaining("need-self-eval-packet"),
  })
  const pending = call("packet-stale", {
    selfEvaluation: {
      worked: "The report was assembled.",
      wentWrong: "Nothing went wrong.",
      struggled: "No obstacle.",
      recommendations: "No follow-up.",
    },
  })
  native = { inputID: "unrelated", restartInputs: [] }
  judgeWait.resolve({ accepted: true, score: 1 })
  await expect(pending).rejects.toThrow("native input changed")
  native = { inputID: "restart", restartInputs: ["original"] }
  await expect(
    call("packet-retry", {
      selfEvaluation: {
        worked: "The report was assembled.",
        wentWrong: "Nothing went wrong.",
        struggled: "No obstacle.",
        recommendations: "No follow-up.",
      },
    }),
  ).resolves.toMatchObject({ content: expect.stringContaining('"status":"passed"') })
})
