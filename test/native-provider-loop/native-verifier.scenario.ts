import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { rmSync } from "node:fs"
import { withNativeServer } from "./native-server.fixture.ts"
import { WRITE_TOOL } from "./native-host.fixture.ts"
import {
  codeModeCall,
  EXECUTE_TOOL,
  nativePlanInput,
  nativeTaskProposal,
  NATIVE_MODEL,
  PLAN_TOOL,
  readTaskCode,
  resultOf,
  TASK_TOOL,
  waitFor,
} from "./native-scheduler-support.ts"

const VERIFICATION_TOOL = "lz-complete-verification"
const RECEIPT_PATH = "native-loop-receipt.txt"
const RECEIPT = "verified by the staged native verifier"
const verifierResult = {
  summary: "Verified the scoped receipt in the assigned worktree",
  evidence: ["Observed the registered receipt tool confirmation"],
  observations: ["The running product exposed the expected receipt content"],
  commitMessage: "feat(test): verify the native receipt",
  commitPaths: [RECEIPT_PATH],
  leaveUncommittedPaths: [],
}
const verifierPacket = {
  worked: "The assigned behavior matched the task contract.",
  wentWrong: "The first observation needed a clearer expected value.",
  struggled: "The verifier compared the live result with the declared acceptance.",
  recommendations: "Keep the live verification evidence with the completed task.",
}

test("a staged Verifier uses its role tool and persists its native acceptance", async () => {
  await withNativeServer(async (client, fixture) => {
    fixture.provider.decisionRepliesEnabled = true
    const proposal = nativeTaskProposal({
      idempotencyKey: "native-provider-loop-verifier",
      objective: "Verify the staged native verifier receipt",
      file: RECEIPT_PATH,
      verificationID: "verifier-receipt",
      content: RECEIPT,
    })
    let architectRequests = 0
    const verifierRequests = new Map<string, number>()
    let taskID: string | undefined
    fixture.provider.respondWith((request) => {
      if (request.kind !== "primary")
        return { kind: "text", text: "Native auxiliary request handled." }
      if (request.agent === "architect") {
        architectRequests += 1
        if (architectRequests === 1)
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-submit-verifier-task",
            input: codeModeCall(TASK_TOOL, proposal),
          }
        if (architectRequests === 2) {
          taskID = resultOf(fixture.provider, TASK_TOOL).taskID
          if (!taskID) throw new Error("The verifier task submission omitted its task ID")
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-submit-verifier-plan",
            input: codeModeCall(PLAN_TOOL, {
              ...nativePlanInput({
                requestID: "native-provider-loop-verifier-plan",
                title: "Native staged verifier",
                objective: "Dispatch the configured Verifier and retain its evidence",
                taskIDs: [taskID],
                verificationID: "verifier-plan-check",
              }),
              workerAgent: "lazers-verifier",
              nodes: [{ taskID, revision: 1, workerAgent: "lazers-verifier" }],
            }),
          }
        }
        return { kind: "text", text: "The verifier plan was admitted." }
      }
      if (request.agent !== "lazers-verifier")
        throw new Error(`Unexpected native role ${request.agent} for staged verifier task`)
      const count = (verifierRequests.get(request.sessionID) ?? 0) + 1
      verifierRequests.set(request.sessionID, count)
      if (!taskID) throw new Error("The verifier request arrived before task admission")
      if (count === 1)
        return {
          kind: "tool",
          name: EXECUTE_TOOL,
          id: "call-verifier-work-and-result",
          input: readTaskCode(
            taskID,
            `const receipt = await tools[${JSON.stringify(WRITE_TOOL)}](${JSON.stringify({ content: RECEIPT, file: RECEIPT_PATH })}); const result = await tools[${JSON.stringify(VERIFICATION_TOOL)}](${JSON.stringify(verifierResult)}); return { task, receipt, result };`,
          ),
        }
      if (count === 2)
        return {
          kind: "tool",
          name: EXECUTE_TOOL,
          id: "call-verifier-self-evaluation",
          input: readTaskCode(
            taskID,
            `return await tools[${JSON.stringify(VERIFICATION_TOOL)}](${JSON.stringify({ selfEvaluation: verifierPacket })});`,
          ),
        }
      if (count === 3) return { kind: "text", text: "The staged verification is complete." }
      throw new Error(`The verifier received an unexpected duplicate turn ${count}`)
    })

    const owner = await client.session.create({
      location: { directory: fixture.root },
      agent: "architect",
      model: NATIVE_MODEL,
    })
    await client.session.prompt({
      sessionID: owner.id,
      text: "Submit and admit the staged Verifier task.",
    })
    await client.experimental.session.wait({ sessionID: owner.id })
    taskID = taskID ?? resultOf(fixture.provider, TASK_TOOL).taskID
    const planID = resultOf(fixture.provider, PLAN_TOOL).planID
    if (!taskID || !planID) throw new Error("The verifier plan did not persist its durable IDs")

    const diagnosticDatabase = new Database(`${fixture.dataDirectory}/tasks.sqlite`, {
      readonly: true,
      strict: true,
    })
    let verifierSessionID: string
    let verifierWorkspace: string | undefined
    try {
      verifierSessionID = await waitFor(
        () =>
          [...verifierRequests.keys()].find(
            (sessionID) => (verifierRequests.get(sessionID) ?? 0) >= 2,
          ),
        "the staged Verifier native turn",
      )
    } catch (error) {
      const plan = diagnosticDatabase
        .query("SELECT state,reason FROM runner_plans WHERE id=?")
        .get(planID)
      const node = diagnosticDatabase
        .query("SELECT state,reason FROM runner_nodes WHERE plan_id=?")
        .get(planID)
      diagnosticDatabase.close()
      throw new Error(
        `${String(error)}; verifier requests=${JSON.stringify([...verifierRequests])}; plan=${JSON.stringify(plan)}; node=${JSON.stringify(node)}`,
        { cause: error },
      )
    }
    diagnosticDatabase.close()
    await client.experimental.session.wait({ sessionID: verifierSessionID })
    const database = new Database(`${fixture.dataDirectory}/tasks.sqlite`, {
      readonly: true,
      strict: true,
    })
    try {
      let attempt: {
        id: string
        task_id: string
        session_id: string
        state: string
        policy: string
      }
      try {
        attempt = await waitFor(() => {
          const row = database
            .query<
              { id: string; task_id: string; session_id: string; state: string; policy: string },
              [string]
            >(
              "SELECT id,task_id,session_id,state,policy FROM runner_attempts WHERE plan_id=? ORDER BY number DESC LIMIT 1",
            )
            .get(planID)
          return row?.state === "accepted" ? row : undefined
        }, "the staged Verifier acceptance")
      } catch (error) {
        const attemptRow = database
          .query("SELECT id,state,artifact FROM runner_attempts WHERE plan_id=?")
          .all(planID)
        throw new Error(
          `${String(error)}; attempt=${JSON.stringify(attemptRow)}; tool=${JSON.stringify(fixture.provider.toolExecutions.filter((execution) => execution.sessionID === verifierSessionID))}`,
          { cause: error },
        )
      }
      expect(attempt).toMatchObject({
        task_id: taskID,
        session_id: verifierSessionID,
        state: "accepted",
      })
      verifierWorkspace = database
        .query<{ workspace: string }, [string]>("SELECT workspace FROM runner_attempts WHERE id=?")
        .get(attempt.id)?.workspace
      expect(JSON.parse(attempt!.policy).agent).toBe("lazers-verifier")
      expect(database.query("SELECT state FROM runner_nodes WHERE plan_id=?").get(planID)).toEqual({
        state: "accepted",
      })
      await waitFor(
        () =>
          database
            .query<{ state: string }, [string]>("SELECT state FROM runner_plans WHERE id=?")
            .get(planID)?.state === "accepted"
            ? true
            : undefined,
        "the staged Verifier plan acceptance",
      )
      const result = database
        .query<{ state: string; route_state: string; packet: string }, [string]>(
          "SELECT state,route_state,packet FROM runner_task_results WHERE attempt_id=? ORDER BY rowid DESC LIMIT 1",
        )
        .get(attempt!.id)
      expect(result).toMatchObject({ state: "complete", route_state: "passed" })
      expect(JSON.parse(result!.packet).worked).toContain("assigned behavior")
    } finally {
      database.close()
    }

    const session = await client.session.get({ sessionID: verifierSessionID })
    expect(session).toMatchObject({
      agent: "lazers-verifier",
      model: NATIVE_MODEL,
      metadata: { lazersAttemptID: expect.any(String) },
    })
    const messages = await client.message.list({ sessionID: verifierSessionID, limit: 100 })
    const toolParts = messages.data.flatMap((message) =>
      message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
    )
    expect(toolParts.map((part) => part.id)).toEqual(
      expect.arrayContaining(["call-verifier-work-and-result", "call-verifier-self-evaluation"]),
    )
    expect(
      fixture.provider.toolExecutions.filter(
        (execution) =>
          execution.tool === VERIFICATION_TOOL && execution.sessionID === verifierSessionID,
      ),
    ).toHaveLength(2)
    expect(
      fixture.provider.toolExecutions.filter(
        (execution) =>
          execution.tool === "lz-get-task" && execution.sessionID === verifierSessionID,
      ),
    ).toHaveLength(2)
    expect(fixture.provider.unclassifiedRequests).toEqual([])
    expect(fixture.provider.unscriptedRequests).toEqual([])
    if (!verifierWorkspace) throw new Error("The accepted verifier attempt has no workspace")
    expect(await Bun.file(`${verifierWorkspace}/${RECEIPT_PATH}`).exists()).toBe(true)
    rmSync(`${verifierWorkspace}/${RECEIPT_PATH}`)
  })
})
