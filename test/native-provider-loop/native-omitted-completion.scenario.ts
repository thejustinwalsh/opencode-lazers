import { GLOBAL_SCOPE } from "../../src/projects/setting-schemas.ts"
import {
  setupSkillMonorepo,
  skillQuestionBatches,
  workerAssignment,
} from "./skill-monorepo.fixture.ts"
import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { rmSync } from "node:fs"
import { ArchitectContact } from "../../src/runner/architect-contact-rpc.ts"
import { withNativeServer } from "./native-server.fixture.ts"
import { RECEIPT_PATH, WRITE_TOOL } from "./native-host.fixture.ts"
import {
  codeModeCall,
  EXECUTE_TOOL,
  IMPLEMENTATION_TOOL,
  implementationPacket,
  nativePlanInput,
  nativeTaskProposal,
  NATIVE_MODEL,
  PLAN_TOOL,
  readTaskCode,
  resultOf,
  TASK_TOOL,
  waitFor,
} from "./native-scheduler-support.ts"

const RECEIPT = "written before the worker forgot its completion tool"
const workerResult = {
  summary: "Recovered the scoped receipt",
  evidence: ["Observed the receipt in the assigned native worktree"],
  commitMessage: "feat(test): recover omitted completion",
  commitPaths: [RECEIPT_PATH],
  leaveUncommittedPaths: [],
}

const withWebSkillDecision = (run: Parameters<typeof withNativeServer>[0]) =>
  withNativeServer(run, undefined, "sample", {
    setup: setupSkillMonorepo,
    decisionProbability: (name) => (name === "scopeSkill0" ? 0.1 : 1),
  })

/**
 * A native worker can stop without calling its role completion tool. The idle hook must leave the
 * assignment durable, and restart must reissue one reminder to the same session rather than
 * creating a second attempt or pretending that the text turn completed the task.
 */
test("an omitted Implementor completion is retried on the same session after restart", async () => {
  await withWebSkillDecision(async (client, fixture, lifecycle) => {
    const location = { directory: fixture.root }
    const contact = client.rpc(ArchitectContact)
    const setContact = (state: "paused" | "enabled") => contact.set({ state }, { location })
    const owner = await client.session.create({
      location,
      agent: "architect",
      model: NATIVE_MODEL,
    })
    const proposal = nativeTaskProposal({
      idempotencyKey: "native-omitted-completion",
      objective: "Recover a receipt after an omitted completion call",
      file: RECEIPT_PATH,
      verificationID: "omitted-completion-receipt",
      content: RECEIPT,
    })
    proposal.createScope = [
      { path: "apps/shared/src/Dialog.tsx", purpose: "HTML dialog focus restoration" },
    ]
    using settings = new Database(`${fixture.dataDirectory}/tasks.sqlite`)
    settings
      .query("INSERT OR REPLACE INTO lazers_settings(scope,name,value,updated_at) VALUES(?,?,?,?)")
      .run(
        GLOBAL_SCOPE,
        "decisionModel",
        JSON.stringify({
          kind: "external",
          providerID: "lazers-native-decision",
          modelID: "fixture",
        }),
        Date.now(),
      )
    fixture.provider.decisionRepliesEnabled = true
    let architectCalls = 0
    let taskID: string | undefined
    let planID: string | undefined
    let workerSessionID: string | undefined
    const workerCalls = new Map<string, number>()
    const omittedTurn = fixture.provider.deferReply()
    fixture.provider.respondWith((request) => {
      if (request.kind !== "primary")
        return { kind: "text", text: "Native auxiliary request handled." }
      if (request.agent === "architect") {
        architectCalls++
        if (architectCalls === 1)
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "submit-omitted-completion-task",
            input: codeModeCall(TASK_TOOL, proposal),
          }
        if (architectCalls === 2) {
          taskID = resultOf(fixture.provider, TASK_TOOL).taskID
          if (!taskID) throw new Error("The omitted-completion task omitted its task ID")
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "admit-omitted-completion-plan",
            input: codeModeCall(PLAN_TOOL, {
              ...nativePlanInput({
                requestID: "native-omitted-completion-plan",
                title: "Omitted completion recovery",
                objective:
                  "Retry the same native assignment after its worker omitted the role tool",
                taskIDs: [taskID],
                verificationID: "omitted-completion-plan",
              }),
              workerAgent: "implementor",
            }),
          }
        }
        return { kind: "text", text: "The omitted-completion plan was admitted." }
      }
      if (request.agent !== "implementor")
        throw new Error(`Unexpected native role ${request.agent}`)
      workerSessionID = request.sessionID
      const count = (workerCalls.get(request.sessionID) ?? 0) + 1
      workerCalls.set(request.sessionID, count)
      if (!taskID) throw new Error("The worker request arrived before task admission")
      if (count === 1) {
        const text = workerAssignment(request)
        expect(text).toContain('react-web for "apps/shared/src/Dialog.tsx"')
        expect(text).not.toContain("react-native for")
        return {
          kind: "tool",
          name: EXECUTE_TOOL,
          id: "write-without-completion",
          input: readTaskCode(
            taskID,
            `return await tools[${JSON.stringify(WRITE_TOOL)}](${JSON.stringify({ content: RECEIPT, file: RECEIPT_PATH })});`,
          ),
        }
      }
      if (count === 2) return omittedTurn.promise
      if (count === 3)
        return {
          kind: "tool",
          name: EXECUTE_TOOL,
          id: "submit-recovered-work",
          input: readTaskCode(
            taskID,
            `return await tools[${JSON.stringify(IMPLEMENTATION_TOOL)}](${JSON.stringify(workerResult)});`,
          ),
        }
      if (count === 4)
        return {
          kind: "tool",
          name: EXECUTE_TOOL,
          id: "submit-recovered-self-evaluation",
          input: codeModeCall(IMPLEMENTATION_TOOL, { selfEvaluation: implementationPacket }),
        }
      return { kind: "text", text: "The recovered assignment is complete." }
    })

    await client.session.prompt({
      sessionID: owner.id,
      text: "Submit and admit the omitted-completion recovery task.",
    })
    taskID = await waitFor(() => {
      const execution = fixture.provider.toolExecutions.find((item) => item.tool === TASK_TOOL)
      return execution?.status === "completed"
        ? resultOf(fixture.provider, TASK_TOOL).taskID
        : undefined
    }, "task admission")
    planID = await waitFor(() => {
      const execution = fixture.provider.toolExecutions.find((item) => item.tool === PLAN_TOOL)
      return execution?.status === "completed"
        ? resultOf(fixture.provider, PLAN_TOOL).planID
        : undefined
    }, "plan admission")
    const worker = await waitFor(() => workerSessionID, "the Implementor native session")
    await waitFor(() => workerCalls.get(worker) === 2 || undefined, "the omitted completion turn")

    // Hold scheduler reconciliation while the text-only turn settles. This makes the restart
    // boundary explicit: the durable task is still running and owns this exact session.
    await setContact("paused")
    omittedTurn.settle({ kind: "text", text: "I forgot to call the completion tool." })
    await client.experimental.session.wait({ sessionID: worker })
    await lifecycle.restart()
    await waitFor(async () => {
      await client.agent.list({ location })
      return await contact.get({}, { location }).catch(() => undefined)
    }, "restarted plugin registration")
    await setContact("enabled")

    await waitFor(
      () => workerCalls.get(worker) === 4 || undefined,
      "the recovered completion route",
    )
    await client.experimental.session.wait({ sessionID: worker })

    await waitFor(() => {
      const database = new Database(`${fixture.dataDirectory}/tasks.sqlite`, {
        readonly: true,
        strict: true,
      })
      try {
        const state = database
          .query<{ state: string }, [string]>("SELECT state FROM runner_plans WHERE id=?")
          .get(planID)?.state
        return state === "accepted" ? state : undefined
      } finally {
        database.close()
      }
    }, "the accepted recovered plan")

    const database = new Database(`${fixture.dataDirectory}/tasks.sqlite`, {
      readonly: true,
      strict: true,
    })
    let workerWorkspace: string | undefined
    try {
      const attempts = database
        .query<{ session_id: string; state: string; workspace: string }, [string]>(
          "SELECT session_id,state,workspace FROM runner_attempts WHERE plan_id=? ORDER BY number",
        )
        .all(planID)
      expect(attempts).toEqual([
        { session_id: worker, state: "accepted", workspace: expect.any(String) },
      ])
      workerWorkspace = attempts[0]?.workspace
      expect(
        database
          .query<{ state: string; input_id: string }, [string]>(
            "SELECT state,input_id FROM runner_task_results WHERE attempt_id=(SELECT id FROM runner_attempts WHERE plan_id=? LIMIT 1) ORDER BY rowid DESC LIMIT 1",
          )
          .get(planID),
      ).toMatchObject({ state: "complete" })
      expect(
        database
          .query<{ n: number }, [string]>(
            "SELECT count(*) AS n FROM runner_transitions WHERE plan_id=? AND event='ATTEMPT_RESUMED' AND json_extract(payload,'$.kind')='missing-result'",
          )
          .get(planID),
      ).toEqual({ n: 1 })
    } finally {
      database.close()
    }
    if (workerWorkspace) rmSync(`${workerWorkspace}/${RECEIPT_PATH}`)

    expect(
      new Set(
        fixture.provider.modelRequests
          .filter((r) => r.agent === "implementor")
          .map((r) => r.sessionID),
      ),
    ).toEqual(new Set([worker]))
    expect(
      fixture.provider.toolExecutions.filter(
        (execution) => execution.tool === IMPLEMENTATION_TOOL && execution.sessionID === worker,
      ),
    ).toHaveLength(2)
    expect(skillQuestionBatches(fixture.provider)).toEqual([["scopeSkill0", "scopeSkill1"]])
    expect(fixture.provider.unscriptedRequests).toEqual([])
    expect(fixture.provider.unclassifiedRequests).toEqual([])
  })
})
