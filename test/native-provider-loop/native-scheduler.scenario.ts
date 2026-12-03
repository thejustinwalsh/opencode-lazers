import { expect, test } from "bun:test"
import { $ } from "bun"
import { Database } from "bun:sqlite"
import { realpathSync } from "node:fs"
import { withNativeServer } from "./native-server.fixture.ts"
import { RECEIPT_PATH, WRITE_TOOL, type CapturedRequest } from "./native-host.fixture.ts"
import {
  assertNativeWorkerBinding,
  codeModeCall,
  IMPLEMENTATION_TOOL,
  implementationResult,
  writeAndReport,
  EXECUTE_TOOL,
  nativePlanInput,
  nativeTaskProposal,
  NATIVE_MODEL,
  PLAN_TOOL,
  resultOf,
  TASK_TOOL,
  waitFor,
} from "./native-scheduler-support.ts"

const RECEIPT = "written by the scheduled native worker"

test("native LAZERS plan dispatches a bound worker session and verifies its actual terminal result", async () => {
  await withNativeServer(async (client, fixture, lifecycle) => {
    const proposal = {
      sessionName: "Fix receipt delivery",
      ...nativeTaskProposal({
        idempotencyKey: "native-provider-loop-scheduler",
        objective: "Write a native-provider-loop receipt from the scheduled worker",
        file: RECEIPT_PATH,
        verificationID: "receipt-content",
        content: RECEIPT,
      }),
    }
    proposal.verification[0]!.command += " || { echo wrong-receipt-content >&2; exit 1; }"
    proposal.acceptance[0]!.assertion = "The final receipt has the expected content"
    const finalReply = fixture.provider.deferReply()
    let architectRequests = 0
    const workerRequests = new Map<string, number>()
    const workerRequestRecords: CapturedRequest[] = []
    fixture.provider.respondWith((request) => {
      if (request.kind !== "primary")
        return { kind: "text", text: "Native auxiliary request handled." }
      if (request.agent === "architect") {
        architectRequests += 1
        if (architectRequests === 1)
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-native-submit-task",
            input: codeModeCall(TASK_TOOL, proposal),
          }
        if (architectRequests === 2) {
          const taskID = resultOf(fixture.provider, TASK_TOOL).taskID
          if (!taskID) throw new Error("The native task submission omitted its task ID")
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-native-submit-plan",
            input: codeModeCall(PLAN_TOOL, {
              workerAgent: "auditor",
              ...nativePlanInput({
                requestID: "native-provider-loop-plan",
                title: "Native provider-loop scheduling",
                objective: "Dispatch and verify the real native worker execution",
                taskIDs: [taskID],
                verificationID: "plan-worktree",
              }),
              nodes: [{ taskID, revision: 1, workerAgent: "lazers-implementor" }],
            }),
          }
        }
        return { kind: "text", text: "The plan was admitted to the native scheduler." }
      }
      if (request.agent === "lazers-implementor") {
        const count = (workerRequests.get(request.sessionID) ?? 0) + 1
        workerRequests.set(request.sessionID, count)
        workerRequestRecords.push(request)
        if (count === 1)
          return {
            kind: "failure",
            message: "temporary scripted provider failure",
            retryable: true,
          }
        if (count === 2 || count === 3)
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: count === 2 ? "call-incomplete-write" : "call-scheduled-native-write",
            input: writeAndReport(WRITE_TOOL, {
              content: count === 2 ? "incorrect receipt" : RECEIPT,
            }),
          }
        if (count === 4) return finalReply.promise
        if (count === 5)
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-report-after-restart",
            input: codeModeCall(IMPLEMENTATION_TOOL, implementationResult),
          }
        if (count === 6) return { kind: "text", text: "The retained work is ready for checks." }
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
      text: "Submit and admit the native-provider-loop fixture task, then let LAZERS run it.",
    })
    await client.experimental.session.wait({ sessionID: owner.id })
    const submittedTaskID = resultOf(fixture.provider, TASK_TOOL).taskID
    const submittedPlanID = resultOf(fixture.provider, PLAN_TOOL).planID
    if (!submittedTaskID) throw new Error("The native task submission omitted its task ID")
    if (!submittedPlanID) throw new Error("The native plan submission omitted its plan ID")
    const taskID = submittedTaskID
    const planID = submittedPlanID
    expect(taskID).toMatch(/^[0-9a-f-]{36}$/)
    expect(planID).toMatch(/^[0-9a-f-]{36}$/)

    const worker = await waitFor(
      () =>
        fixture.provider.modelRequests.find(
          (request) =>
            request.agent === "lazers-implementor" &&
            request.kind === "primary" &&
            workerRequests.has(request.sessionID),
        )?.sessionID,
      "the scheduled native worker model request",
    )
    await waitFor(
      () => workerRequests.get(worker) === 4 || undefined,
      "submitted result with native turn still open",
    )
    const database = new Database(`${fixture.dataDirectory}/tasks.sqlite`, {
      readonly: true,
      strict: true,
    })
    let plan: { state: string; reason: string | null } | null
    let nodes: Array<{ task_id: string; state: string; reason: string | null }>
    let attempts: Array<{
      id: string
      task_id: string
      session_id: string
      message_id: string
      workspace: string
      artifact: string | null
      state: string
    }>
    let effects: Array<{
      attempt_id: string | null
      kind: string
      state: string
      receipt: string | null
      payload: string
    }>
    try {
      const before = database
        .query<{ input_id: string; state: string; result: string }, [string]>(
          "SELECT r.input_id,r.state,r.result FROM runner_task_results r JOIN runner_attempts a ON a.id=r.attempt_id WHERE a.task_id=? AND r.assignment_id=a.message_id",
        )
        .get(taskID)!
      expect(before.state).toBe("submitted")
      const responses = fixture.provider.toolExecutions
        .filter((e) => e.tool === IMPLEMENTATION_TOOL && e.sessionID === worker)
        .map((e) => JSON.parse(JSON.parse(e.content!)[0].text))
      expect(responses).toEqual([
        expect.objectContaining({
          status: "failed",
          feedback: expect.stringContaining("wrong-receipt-content"),
        }),
        expect.objectContaining({ status: "passed" }),
      ])
      expect(
        database
          .query(
            "SELECT count(DISTINCT json_extract(payload,'$.inputID')) AS inputs FROM runner_transitions WHERE plan_id=? AND event='SUBMISSION_CHECKS_STARTED'",
          )
          .get(planID),
      ).toEqual({ inputs: 1 })

      expect(JSON.parse(before.result).summary).toBe("Wrote the scoped receipt")
      expect(database.query("SELECT state FROM runner_nodes WHERE task_id=?").get(taskID)).toEqual({
        state: "running",
      })
      await lifecycle.restart()
      await client.agent.list({ location: { directory: fixture.root } })
      expect(
        database
          .query("SELECT state FROM runner_task_results WHERE input_id=?")
          .get(before.input_id),
      ).toEqual({ state: "submitted" })
      expect(
        database
          .query(
            "SELECT count(*) AS n FROM runner_effects WHERE kind='verify:receipt-content' AND json_extract(payload,'$.messageID')=?",
          )
          .get(before.input_id),
      ).toEqual({ n: 2 })
      finalReply.settle({ kind: "text", text: "The scoped receipt is written." })
      await client.experimental.session.wait({ sessionID: worker })
      plan = await waitFor(
        () => {
          const row = database
            .query<{ state: string; reason: string | null }, [string]>(
              "SELECT state, reason FROM runner_plans WHERE id=?",
            )
            .get(planID)
          return ["accepted", "failed", "blocked"].includes(row?.state ?? "") ? row : undefined
        },
        "the admitted plan's terminal runtime state",
        30_000,
      )
      const records = database
        .query<{ input_id: string; state: string }, [string]>(
          "SELECT r.input_id,r.state FROM runner_task_results r JOIN runner_attempts a ON a.id=r.attempt_id WHERE a.task_id=? AND a.message_id=r.assignment_id ORDER BY r.rowid",
        )
        .all(taskID)
      expect(records).toEqual([
        { input_id: before.input_id, state: "submitted" },
        { input_id: expect.any(String), state: "complete" },
      ])
      expect(records[1]!.input_id).not.toBe(before.input_id)
      nodes = database
        .query<{ task_id: string; state: string; reason: string | null }, [string]>(
          "SELECT task_id, state, reason FROM runner_nodes WHERE plan_id=? ORDER BY ordinal",
        )
        .all(planID)
      attempts = database
        .query<
          {
            id: string
            task_id: string
            session_id: string
            message_id: string
            workspace: string
            artifact: string | null
            state: string
          },
          [string]
        >(
          "SELECT id, task_id, session_id, message_id, workspace, artifact, state FROM runner_attempts WHERE plan_id=? ORDER BY started_at, number",
        )
        .all(planID)
      effects = database
        .query<
          {
            attempt_id: string | null
            kind: string
            state: string
            receipt: string | null
            payload: string
          },
          [string]
        >(
          "SELECT attempt_id, kind, state, receipt, payload FROM runner_effects WHERE plan_id=? ORDER BY rowid",
        )
        .all(planID)
    } finally {
      finalReply.settle({ kind: "text", text: "End the turn." })
      database.close()
    }

    expect(plan).toMatchObject({ state: "accepted", reason: null })
    expect(nodes).toEqual([{ task_id: taskID, state: "accepted", reason: null }])
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({
      task_id: taskID,
      session_id: worker,
      workspace: fixture.provider.toolEffects[0]?.directory,
      state: "accepted",
    })
    await assertNativeWorkerBinding(client, attempts[0]!, owner.projectID)
    expect((await client.session.get({ sessionID: worker })).title).toMatch(
      /^🛠️ .+-[0-9]+ · Fix receipt delivery$/,
    )
    const artifact = attempts[0]?.artifact ?? ""
    expect(artifact).toMatch(/^[a-f0-9]{40,64}$/)
    expect(effects.some((effect) => effect.attempt_id === attempts[0]?.id)).toBe(true)
    expect(effects).toContainEqual(
      expect.objectContaining({
        attempt_id: attempts[0]?.id,
        kind: "verify:receipt-content",
        state: "completed",
      }),
    )
    const checked = effects.filter((effect) => effect.kind === "verify:receipt-content")
    expect(checked.map((effect) => JSON.parse(effect.receipt!).check.exitCode)).toEqual([1, 0])
    const verification = checked.at(-1)
    expect(JSON.parse(verification?.receipt ?? "null")?.check).toMatchObject({
      id: "receipt-content",
      command: proposal.verification[0]!.command,
      cwd: attempts[0]!.workspace,
      artifact,
      exitCode: 0,
      timedOut: false,
      processCleanup: { state: "settled" },
    })
    expect(fixture.provider.toolEffects).toHaveLength(2)
    expect(fixture.provider.toolEffects.at(-1)).toMatchObject({
      sessionID: worker,
      agent: "lazers-implementor",
      directory: attempts[0]?.workspace,
      content: RECEIPT,
    })
    const artifactReceipt = await $`git -C ${fixture.root} show ${artifact}:${RECEIPT_PATH}`.text()
    expect(artifactReceipt).toBe(RECEIPT)

    const workerMessages = await client.message.list({ sessionID: worker, limit: 100 })
    const workerToolParts = workerMessages.data.flatMap((message) =>
      message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
    )
    const workerToolMessage = workerMessages.data.find(
      (message) =>
        message.type === "assistant" &&
        message.content.some(
          (part) => part.type === "tool" && part.id === "call-scheduled-native-write",
        ),
    )
    expect(workerToolParts).toHaveLength(3)
    expect(workerToolParts.map((p) => p.id)).toContain("call-scheduled-native-write")
    expect(workerToolParts[0]?.state.status).toBe("completed")
    expect(workerToolMessage).toBeDefined()
    expect(workerRequestRecords).toHaveLength(6)
    expect(JSON.stringify(workerRequestRecords[2]?.prompt)).toContain("wrong-receipt-content")
    expect(JSON.stringify(workerRequestRecords[1]?.prompt)).toBe(
      JSON.stringify(workerRequestRecords[0]?.prompt),
    )
    expect(JSON.stringify(workerRequestRecords[3]?.prompt)).toContain(`receipt written: ${RECEIPT}`)
    expect(fixture.provider.retries).toEqual([
      expect.objectContaining({
        sessionID: worker,
        agent: "lazers-implementor",
        providerID: "lazers-native-test",
        modelID: "fixture",
        attempt: 2,
        retry: true,
        delay: 0,
        error: expect.stringContaining("temporary scripted provider failure"),
      }),
    ])
    const writeExecution = fixture.provider.toolExecutions.find(
      (execution) => execution.tool === WRITE_TOOL && execution.messageID === workerToolMessage?.id,
    )
    expect(fixture.provider.toolExecutions).toContainEqual(
      expect.objectContaining({
        tool: WRITE_TOOL,
        sessionID: worker,
        agent: "lazers-implementor",
        messageID: workerToolMessage?.id,
        callID: fixture.provider.toolEffects.at(-1)?.callID,
        status: "completed",
      }),
    )
    expect(writeExecution?.content).toContain(`receipt written: ${RECEIPT}`)
    expect(
      fixture.provider.requests
        .filter((request) => request.sessionID === worker)
        .map(({ sessionID, agent, kind }) => [sessionID, agent, kind]),
    ).toEqual(
      fixture.provider.modelRequests
        .filter((request) => request.sessionID === worker)
        .map(({ sessionID, agent, kind }) => [sessionID, agent, kind]),
    )
    expect(fixture.provider.unclassifiedRequests).toEqual([])
    expect(fixture.provider.unscriptedRequests).toEqual([])

    const nativeProject = (await client.project.list()).find(
      (project) => realpathSync(project.canonical) === realpathSync(fixture.root),
    )
    if (!nativeProject) throw new Error("The fixture root has no native OpenCode project record")
    const workspace = attempts[0]!.workspace
    const nativeWorktrees = await client.worktree.list({ projectID: nativeProject.id })
    expect(nativeWorktrees).toContainEqual(expect.objectContaining({ directory: workspace }))
    const workspaceStatus = await $`git -C ${workspace} status --porcelain`.text()
    expect(workspaceStatus).toBe("")
  })
})
