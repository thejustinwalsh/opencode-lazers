import { expect, test } from "bun:test"
import { $ } from "bun"
import { Database } from "bun:sqlite"
import { existsSync, rmSync } from "node:fs"
import {
  INDEPENDENT_RECEIPT_PATH,
  WRITE_TOOL,
  type CapturedRequest,
} from "./native-host.fixture.ts"
import { withNativeServer } from "./native-server.fixture.ts"
import {
  assertNativeWorkerBinding,
  codeModeCall,
  writeAndReport,
  EXECUTE_TOOL,
  nativePlanInput,
  nativeTaskProposal,
  NATIVE_MODEL,
  PLAN_TOOL,
  resultOf,
  submitSelfEvaluation,
  TASK_TOOL,
  waitFor,
} from "./native-scheduler-support.ts"

const FAILURE_FILE = "native-loop-terminal-failure.txt"
const SUCCESS_CONTENT = "independent native task completed"

type Attempt = {
  id: string
  task_id: string
  session_id: string
  message_id: string
  state: string
  workspace: string
  artifact: string | null
}

test("a terminal native provider failure stays failed while an independent eligible plan completes", async () => {
  await withNativeServer(async (client, fixture) => {
    const failedProposal = nativeTaskProposal({
      idempotencyKey: "native-provider-loop-terminal-failure",
      objective: "Terminal provider failure task must not report acceptance",
      file: FAILURE_FILE,
      verificationID: "failed-task-check",
      content: "this file must never be written",
    })
    const successfulProposal = nativeTaskProposal({
      idempotencyKey: "native-provider-loop-independent",
      objective: "Independent eligible task writes its own scoped receipt",
      file: INDEPENDENT_RECEIPT_PATH,
      verificationID: "independent-task-check",
      content: SUCCESS_CONTENT,
    })
    let architectRequests = 0
    const workerRequestCounts = new Map<string, number>()
    const workerRequests = new Map<string, CapturedRequest[]>()
    let failedWorker: string | undefined
    let successfulWorker: string | undefined
    let submittedFailedTaskID: string | undefined
    let submittedSuccessfulTaskID: string | undefined
    const taskIDForSession = (sessionID: string) => {
      const database = new Database(`${fixture.dataDirectory}/tasks.sqlite`, {
        readonly: true,
        strict: true,
      })
      try {
        return database
          .query<{ task_id: string }, [string]>(
            "SELECT task_id FROM runner_attempts WHERE session_id=? ORDER BY started_at DESC LIMIT 1",
          )
          .get(sessionID)?.task_id
      } finally {
        database.close()
      }
    }

    fixture.provider.respondWith((request) => {
      if (request.kind !== "primary")
        return { kind: "text", text: "Native auxiliary request handled." }
      if (request.agent === "architect") {
        architectRequests += 1
        if (architectRequests === 1)
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-submit-terminal-task",
            input: codeModeCall(TASK_TOOL, failedProposal),
          }
        if (architectRequests === 2)
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-submit-independent-task",
            input: codeModeCall(TASK_TOOL, successfulProposal),
          }
        if (architectRequests === 3) {
          const taskID = resultOf(fixture.provider, TASK_TOOL, 0).taskID
          if (!taskID) throw new Error("Terminal task submission omitted its task ID")
          submittedFailedTaskID = taskID
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-admit-terminal-plan",
            input: codeModeCall(
              PLAN_TOOL,
              nativePlanInput({
                requestID: "native-terminal-failure-plan",
                title: "Terminal provider failure",
                objective: "Record a truthful terminal provider failure",
                taskIDs: [taskID],
                verificationID: "terminal-plan-check",
              }),
            ),
          }
        }
        if (architectRequests === 4) {
          const taskID = resultOf(fixture.provider, TASK_TOOL, 1).taskID
          if (!taskID) throw new Error("Independent task submission omitted its task ID")
          submittedSuccessfulTaskID = taskID
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-admit-independent-plan",
            input: codeModeCall(
              PLAN_TOOL,
              nativePlanInput({
                requestID: "native-independent-plan",
                title: "Independent native task",
                objective: "Complete eligible work independently of the failed plan",
                taskIDs: [taskID],
                verificationID: "independent-plan-check",
              }),
            ),
          }
        }
        return { kind: "text", text: "Both plans were submitted." }
      }
      if (request.agent === "lazers-implementor") {
        const count = (workerRequestCounts.get(request.sessionID) ?? 0) + 1
        workerRequestCounts.set(request.sessionID, count)
        const records = workerRequests.get(request.sessionID) ?? []
        records.push(request)
        workerRequests.set(request.sessionID, records)
        const taskID = taskIDForSession(request.sessionID)

        if (taskID === submittedFailedTaskID) {
          failedWorker = request.sessionID
          return {
            kind: "failure",
            message: "terminal scripted provider failure",
            retryable: false,
          }
        }
        if (taskID === submittedSuccessfulTaskID) {
          successfulWorker = request.sessionID
          if (count === 1)
            return {
              kind: "tool",
              name: EXECUTE_TOOL,
              id: "call-independent-native-write",
              input: writeAndReport(WRITE_TOOL, {
                content: SUCCESS_CONTENT,
                file: INDEPENDENT_RECEIPT_PATH,
              }),
            }
          if (count === 2)
            return {
              kind: "tool",
              name: EXECUTE_TOOL,
              id: "call-independent-native-self-evaluation",
              input: submitSelfEvaluation(),
            }
          if (count === 3) return { kind: "text", text: "The independent receipt is written." }
        }
      }
      return { kind: "text", text: "Unexpected native request; the test must fail." }
    })

    const owner = await client.session.create({
      location: { directory: fixture.root },
      agent: "architect",
      model: NATIVE_MODEL,
    })
    await client.session.prompt({
      sessionID: owner.id,
      text: "Submit two separate plans: one with a terminal provider error and one independent task.",
    })
    await client.experimental.session.wait({ sessionID: owner.id })
    const failedTaskID = resultOf(fixture.provider, TASK_TOOL, 0).taskID
    const successfulTaskID = resultOf(fixture.provider, TASK_TOOL, 1).taskID
    const failedPlanID = resultOf(fixture.provider, PLAN_TOOL, 0).planID
    const successfulPlanID = resultOf(fixture.provider, PLAN_TOOL, 1).planID
    if (!failedTaskID || !successfulTaskID || !failedPlanID || !successfulPlanID)
      throw new Error("A native task or plan submission omitted its durable ID")

    const sessions = await waitFor(() => {
      if (failedWorker && successfulWorker) return [failedWorker, successfulWorker] as const
      return undefined
    }, "both distinct native worker sessions")
    expect(sessions[0]).not.toBe(sessions[1])
    await Promise.all(sessions.map((sessionID) => client.experimental.session.wait({ sessionID })))

    const database = new Database(`${fixture.dataDirectory}/tasks.sqlite`, {
      readonly: true,
      strict: true,
    })
    let failedPlan: { state: string; reason: string | null } | null
    let successfulPlan: { state: string; reason: string | null } | null
    let failedAttempts: Attempt[]
    let successfulAttempts: Attempt[]
    let failedEffects: Array<{
      attempt_id: string | null
      kind: string
      state: string
    }>
    let successfulEffects: Array<{
      attempt_id: string | null
      kind: string
      state: string
      receipt: string | null
    }>
    try {
      const terminalStates = new Set(["accepted", "failed", "blocked"])
      ;[failedPlan, successfulPlan] = await waitFor(() => {
        const failed = database
          .query<{ state: string; reason: string | null }, [string]>(
            "SELECT state, reason FROM runner_plans WHERE id=?",
          )
          .get(failedPlanID)
        const successful = database
          .query<{ state: string; reason: string | null }, [string]>(
            "SELECT state, reason FROM runner_plans WHERE id=?",
          )
          .get(successfulPlanID)
        if (terminalStates.has(failed?.state ?? "") && terminalStates.has(successful?.state ?? ""))
          return [failed, successful] as const
        return undefined
      }, "terminal outcomes for both independent plans")
      failedAttempts = database
        .query<Attempt, [string]>(
          "SELECT id, task_id, session_id, message_id, state, workspace, artifact FROM runner_attempts WHERE plan_id=?",
        )
        .all(failedPlanID)
      successfulAttempts = database
        .query<Attempt, [string]>(
          "SELECT id, task_id, session_id, message_id, state, workspace, artifact FROM runner_attempts WHERE plan_id=?",
        )
        .all(successfulPlanID)
      failedEffects = database
        .query<{ attempt_id: string | null; kind: string; state: string }, [string]>(
          "SELECT attempt_id, kind, state FROM runner_effects WHERE plan_id=?",
        )
        .all(failedPlanID)
      successfulEffects = database
        .query<
          { attempt_id: string | null; kind: string; state: string; receipt: string | null },
          [string]
        >("SELECT attempt_id, kind, state, receipt FROM runner_effects WHERE plan_id=?")
        .all(successfulPlanID)
    } finally {
      database.close()
    }

    expect(failedPlan).toMatchObject({ state: "blocked" })
    expect(failedPlan?.reason).toContain("Worker failed")
    expect(successfulPlan).toMatchObject({ state: "accepted", reason: null })
    expect(failedAttempts).toHaveLength(1)
    expect(failedAttempts[0]).toMatchObject({
      task_id: failedTaskID,
      session_id: sessions[0],
      state: "failed",
      artifact: null,
    })
    expect(successfulAttempts).toHaveLength(1)
    expect(successfulAttempts[0]).toMatchObject({
      task_id: successfulTaskID,
      session_id: sessions[1],
      state: "accepted",
    })
    await assertNativeWorkerBinding(client, failedAttempts[0]!, owner.projectID)
    await assertNativeWorkerBinding(client, successfulAttempts[0]!, owner.projectID)
    expect(failedWorker).toBe(sessions[0])
    expect(successfulWorker).toBe(sessions[1])

    const failedRequests = workerRequests.get(sessions[0]) ?? []
    const successfulRequests = workerRequests.get(sessions[1]) ?? []
    expect(failedRequests).toHaveLength(1)
    expect(failedRequests[0]).toMatchObject({
      agent: "lazers-implementor",
      providerID: "lazers-native-test",
      modelID: "fixture",
    })
    expect(successfulRequests).toHaveLength(3)
    expect(successfulRequests.every((request) => request.providerID === "lazers-native-test")).toBe(
      true,
    )
    expect(successfulRequests.every((request) => request.modelID === "fixture")).toBe(true)
    expect(fixture.provider.retries.filter((retry) => retry.sessionID === sessions[0])).toEqual([
      expect.objectContaining({
        sessionID: sessions[0],
        agent: "lazers-implementor",
        providerID: "lazers-native-test",
        modelID: "fixture",
        attempt: 2,
        retry: false,
        delay: null,
        error: expect.stringContaining("terminal scripted provider failure"),
      }),
    ])
    expect(failedEffects.every((effect) => effect.kind !== "verify:failed-task-check")).toBe(true)
    expect(failedEffects.every((effect) => effect.attempt_id === failedAttempts[0]?.id)).toBe(true)
    expect(existsSync(`${fixture.root}/${FAILURE_FILE}`)).toBe(false)

    expect(fixture.provider.toolEffects).toHaveLength(1)
    expect(fixture.provider.toolEffects[0]).toMatchObject({
      sessionID: sessions[1],
      agent: "lazers-implementor",
      directory: successfulAttempts[0]?.workspace,
      file: `${successfulAttempts[0]?.workspace}/${INDEPENDENT_RECEIPT_PATH}`,
      content: SUCCESS_CONTENT,
    })
    expect(successfulEffects).toContainEqual(
      expect.objectContaining({
        attempt_id: successfulAttempts[0]?.id,
        kind: "verify:independent-task-check",
        state: "completed",
      }),
    )
    const artifact = successfulAttempts[0]?.artifact
    if (!artifact) throw new Error("The independent accepted attempt has no artifact commit")
    const artifactReceipt =
      await $`git -C ${fixture.root} show ${artifact}:${INDEPENDENT_RECEIPT_PATH}`.text()
    expect(artifactReceipt).toBe(SUCCESS_CONTENT)

    const successfulMessages = await client.message.list({ sessionID: sessions[1], limit: 100 })
    const successfulToolParts = successfulMessages.data.flatMap((message) =>
      message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
    )
    expect(successfulToolParts).toHaveLength(2)
    const successfulWritePart = successfulToolParts.find(
      (part) => part.id === "call-independent-native-write",
    )
    expect(successfulWritePart).toBeDefined()
    expect(successfulWritePart?.state.status).toBe("completed")
    expect(JSON.stringify(successfulRequests[1]?.prompt)).toContain(
      `receipt written: ${SUCCESS_CONTENT}`,
    )
    expect(
      fixture.provider.requests
        .filter((request) => sessions.includes(request.sessionID))
        .map(({ sessionID, agent, kind }) => [sessionID, agent, kind]),
    ).toEqual(
      fixture.provider.modelRequests
        .filter((request) => sessions.includes(request.sessionID))
        .map(({ sessionID, agent, kind }) => [sessionID, agent, kind]),
    )
    expect(fixture.provider.unclassifiedRequests).toEqual([])
    expect(fixture.provider.unscriptedRequests).toEqual([])
    const successfulWorkspace = successfulAttempts[0]?.workspace
    if (!successfulWorkspace) throw new Error("The successful attempt has no workspace")
    expect(existsSync(`${successfulWorkspace}/${INDEPENDENT_RECEIPT_PATH}`)).toBe(true)
    rmSync(`${successfulWorkspace}/${INDEPENDENT_RECEIPT_PATH}`)
  })
})
