import { expect, test } from "bun:test"
import { $ } from "bun"
import { Database } from "bun:sqlite"
import { existsSync, readFileSync, rmSync } from "node:fs"
import {
  INDEPENDENT_RECEIPT_PATH,
  RECEIPT_PATH,
  WRITE_TOOL,
  type CapturedRequest,
} from "./native-host.fixture.ts"
import { withNativeServer } from "./native-server.fixture.ts"
import {
  assertNativeWorkerBinding,
  codeModeCall,
  IMPLEMENTATION_TOOL,
  implementationPacket,
  implementationResult,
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

const INDEPENDENT_FILE = INDEPENDENT_RECEIPT_PATH
const RECEIPT = "work written before the provider request was interrupted"
const INDEPENDENT_CONTENT = "independent native work completed"

type Attempt = {
  id: string
  task_id: string
  session_id: string
  message_id: string
  workspace: string
  base_commit: string
  state: string
  artifact: string | null
}

type Effect = {
  attempt_id: string | null
  kind: string
  state: string
  receipt: string | null
}

test("native restart recovers the exact interrupted attempt without replay or cross-session acceptance", async () => {
  await withNativeServer(async (client, fixture, lifecycle) => {
    const interruptedProposal = nativeTaskProposal({
      idempotencyKey: "native-provider-loop-interrupted",
      objective: "Preserve work made before an interrupted native model request",
      file: RECEIPT_PATH,
      verificationID: "restart-receipt",
      content: RECEIPT,
    })
    const independentProposal = nativeTaskProposal({
      idempotencyKey: "native-provider-loop-restart-independent",
      objective: "Complete a separate eligible native task",
      file: INDEPENDENT_FILE,
      verificationID: "restart-independent-receipt",
      content: INDEPENDENT_CONTENT,
    })
    let architectRequests = 0
    let interruptedTaskID: string | undefined
    let independentTaskID: string | undefined
    let interruptedWorker: string | undefined
    let independentWorker: string | undefined
    const requestCounts = new Map<string, number>()
    const workerRequests = new Map<string, CapturedRequest[]>()
    let signalBlocked!: () => void
    const blocked = new Promise<void>((resolve) => {
      signalBlocked = resolve
    })
    const blockedReply = fixture.provider.deferReply()

    const withDatabase = <A>(read: (database: Database) => A): A => {
      const database = new Database(`${fixture.dataDirectory}/tasks.sqlite`, {
        readonly: true,
        strict: true,
      })
      try {
        return read(database)
      } finally {
        database.close()
      }
    }
    const taskForSession = (sessionID: string) =>
      withDatabase(
        (database) =>
          database
            .query<{ task_id: string }, [string]>(
              "SELECT task_id FROM runner_attempts WHERE session_id=? ORDER BY started_at DESC LIMIT 1",
            )
            .get(sessionID)?.task_id,
      )
    const planState = (planID: string) =>
      withDatabase(
        (database) =>
          database
            .query<{ state: string; reason: string | null }, [string]>(
              "SELECT state, reason FROM runner_plans WHERE id=?",
            )
            .get(planID) ?? null,
      )
    const attemptForTask = (planID: string, taskID: string) =>
      withDatabase(
        (database) =>
          database
            .query<Attempt, [string, string]>(
              "SELECT id, task_id, session_id, message_id, workspace, base_commit, state, artifact FROM runner_attempts WHERE plan_id=? AND task_id=? ORDER BY number DESC LIMIT 1",
            )
            .get(planID, taskID) ?? null,
      )
    const effectsForPlan = (planID: string) =>
      withDatabase((database) =>
        database
          .query<Effect, [string]>(
            "SELECT attempt_id, kind, state, receipt FROM runner_effects WHERE plan_id=?",
          )
          .all(planID),
      )

    fixture.provider.respondWith((request) => {
      if (request.kind !== "primary")
        return { kind: "text", text: "Native auxiliary request handled." }
      if (request.agent === "architect") {
        architectRequests += 1
        if (architectRequests === 1)
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-submit-restart-task",
            input: codeModeCall(TASK_TOOL, interruptedProposal),
          }
        if (architectRequests === 2)
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-submit-independent-restart-task",
            input: codeModeCall(TASK_TOOL, independentProposal),
          }
        if (architectRequests === 3) {
          interruptedTaskID = resultOf(fixture.provider, TASK_TOOL, 0).taskID
          if (!interruptedTaskID) throw new Error("Interrupted task submission omitted its ID")
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-admit-restart-task",
            input: codeModeCall(
              PLAN_TOOL,
              nativePlanInput({
                requestID: "native-provider-loop-restart-plan",
                title: "Interrupted native attempt",
                objective: "Recover the exact interrupted attempt after a host restart",
                taskIDs: [interruptedTaskID],
                verificationID: "restart-plan-check",
              }),
            ),
          }
        }
        if (architectRequests === 4) {
          independentTaskID = resultOf(fixture.provider, TASK_TOOL, 1).taskID
          if (!independentTaskID) throw new Error("Independent task submission omitted its ID")
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-admit-independent-restart-plan",
            input: codeModeCall(
              PLAN_TOOL,
              nativePlanInput({
                requestID: "native-provider-loop-restart-independent-plan",
                title: "Independent native plan",
                objective: "Prove separate native worker attribution during recovery",
                taskIDs: [independentTaskID],
                verificationID: "restart-independent-plan-check",
              }),
            ),
          }
        }
        return { kind: "text", text: "Both native plans were admitted." }
      }

      if (request.agent === "lazers-implementor") {
        const taskID = taskForSession(request.sessionID)
        if (!taskID)
          throw new Error(`Native worker request ${request.sessionID} has no durable task binding`)
        const count = (requestCounts.get(request.sessionID) ?? 0) + 1
        requestCounts.set(request.sessionID, count)
        const records = workerRequests.get(request.sessionID) ?? []
        records.push(request)
        workerRequests.set(request.sessionID, records)

        if (taskID === interruptedTaskID) {
          interruptedWorker = request.sessionID
          if (count === 1)
            return {
              kind: "tool",
              name: EXECUTE_TOOL,
              id: "call-restart-native-write",
              input: readTaskCode(
                taskID,
                `const receipt = await tools[${JSON.stringify(WRITE_TOOL)}](${JSON.stringify({ content: RECEIPT })}); const extra = await tools[${JSON.stringify(WRITE_TOOL)}](${JSON.stringify({ content: "retained native work", file: INDEPENDENT_FILE })}); const result = await tools[${JSON.stringify(IMPLEMENTATION_TOOL)}](${JSON.stringify({ ...implementationResult, commitPaths: [RECEIPT_PATH], leaveUncommittedPaths: [INDEPENDENT_FILE] })}); return { task, receipt, extra, result };`,
              ),
            }
          if (count === 2) {
            signalBlocked()
            return blockedReply.promise
          }
          if (count === 3)
            return {
              kind: "tool",
              name: EXECUTE_TOOL,
              id: "call-restart-resumed-work",
              input: readTaskCode(
                taskID,
                `return await tools[${JSON.stringify(IMPLEMENTATION_TOOL)}](${JSON.stringify({ selfEvaluation: implementationPacket })});`,
              ),
            }
          if (count === 4)
            return { kind: "text", text: "The retained receipt is present after recovery." }
          throw new Error(
            `The interrupted worker received an unapproved or duplicate request; retries=${JSON.stringify(fixture.provider.retries)}`,
          )
        }

        if (taskID === independentTaskID) {
          independentWorker = request.sessionID
          if (count === 1)
            return {
              kind: "tool",
              name: EXECUTE_TOOL,
              id: "call-restart-independent-write",
              input: readTaskCode(
                taskID,
                `const receipt = await tools[${JSON.stringify(WRITE_TOOL)}](${JSON.stringify({ content: INDEPENDENT_CONTENT, file: INDEPENDENT_FILE })}); const result = await tools[${JSON.stringify(IMPLEMENTATION_TOOL)}](${JSON.stringify({ ...implementationResult, commitPaths: [INDEPENDENT_FILE], leaveUncommittedPaths: [] })}); return { task, receipt, result };`,
              ),
            }
          if (count === 2)
            return {
              kind: "tool",
              name: EXECUTE_TOOL,
              id: "call-restart-independent-self-evaluation",
              input: readTaskCode(
                taskID,
                `return await tools[${JSON.stringify(IMPLEMENTATION_TOOL)}](${JSON.stringify({ selfEvaluation: implementationPacket })});`,
              ),
            }
          if (count === 3) return { kind: "text", text: "The independent receipt is complete." }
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
      text: "Admit an interrupted task and a separate independent native task.",
    })
    await client.experimental.session.wait({ sessionID: owner.id })

    const interruptedPlanID = resultOf(fixture.provider, PLAN_TOOL, 0).planID
    const independentPlanID = resultOf(fixture.provider, PLAN_TOOL, 1).planID
    const interruptedTask = interruptedTaskID
    const independentTask = independentTaskID
    if (!interruptedTask || !independentTask || !interruptedPlanID || !independentPlanID)
      throw new Error("A native task or plan submission omitted its durable ID")

    const bindings = await waitFor(() => {
      if (!interruptedWorker || !independentWorker) return undefined
      const interrupted = attemptForTask(interruptedPlanID, interruptedTask)
      const independent = attemptForTask(independentPlanID, independentTask)
      if (!interrupted || !independent) return undefined
      return { interrupted, independent }
    }, "two durable native worker bindings")
    const interruptedSession = bindings.interrupted.session_id
    const independentSession = bindings.independent.session_id
    if (interruptedWorker !== interruptedSession || independentWorker !== independentSession)
      throw new Error("A native provider request crossed its durable task/session binding")
    expect(interruptedSession).not.toBe(independentSession)

    await blocked
    await client.experimental.session.wait({ sessionID: independentSession })
    const independentPlan = await waitFor(() => {
      const plan = planState(independentPlanID)
      return plan?.state === "accepted" ? plan : undefined
    }, "independent native plan acceptance")
    expect(independentPlan).toMatchObject({ state: "accepted", reason: null })

    const beforeInterrupt = attemptForTask(interruptedPlanID, interruptedTask)
    if (!beforeInterrupt) throw new Error("The interrupted attempt disappeared before interruption")
    expect(existsSync(`${beforeInterrupt.workspace}/${RECEIPT_PATH}`)).toBe(true)
    expect(readFileSync(`${beforeInterrupt.workspace}/${RECEIPT_PATH}`, "utf8")).toBe(RECEIPT)
    const states = () =>
      withDatabase((db) =>
        db
          .query<
            {
              state: string
              input_id: string
              route_state: string
              verdict: string | null
              packet: string | null
            },
            [string]
          >(
            "SELECT state,input_id,route_state,verdict,packet FROM runner_task_results WHERE attempt_id=? ORDER BY rowid",
          )
          .all(beforeInterrupt.id),
      )
    expect(states()).toEqual([
      expect.objectContaining({ state: "submitted", input_id: beforeInterrupt.message_id }),
    ])
    expect(effectsForPlan(interruptedPlanID).some((e) => e.kind === "verify:restart-receipt")).toBe(
      true,
    )
    await client.session.interrupt({ sessionID: interruptedSession })
    blockedReply.settle({ kind: "text", text: "The native turn was interrupted." })
    await client.experimental.session.wait({ sessionID: interruptedSession })
    const sessionAfterInterrupt = await client.session.get({ sessionID: interruptedSession })
    expect(sessionAfterInterrupt.outcome).toBe("interrupted")
    expect(planState(interruptedPlanID)?.state).not.toBe("accepted")
    const retainedAttempt = attemptForTask(interruptedPlanID, interruptedTask)
    if (!retainedAttempt) throw new Error("The interrupted attempt was not retained")
    expect(retainedAttempt).toMatchObject({
      id: bindings.interrupted.id,
      task_id: interruptedTask,
      session_id: interruptedSession,
      message_id: bindings.interrupted.message_id,
      workspace: bindings.interrupted.workspace,
      base_commit: bindings.interrupted.base_commit,
      state: "running",
      artifact: expect.any(String),
    })
    await assertNativeWorkerBinding(client, retainedAttempt, owner.projectID)
    expect(attemptForTask(independentPlanID, independentTask)).toMatchObject({
      session_id: independentSession,
      state: "accepted",
    })
    expect(fixture.provider.toolEffects).toContainEqual(
      expect.objectContaining({
        sessionID: interruptedSession,
        agent: "lazers-implementor",
        directory: retainedAttempt.workspace,
        file: `${retainedAttempt.workspace}/${RECEIPT_PATH}`,
        content: RECEIPT,
      }),
    )
    expect(
      fixture.provider.toolEffects.filter((effect) => effect.sessionID === interruptedSession),
    ).toHaveLength(2)
    const interruptedMessagesBeforeRestart = await client.message.list({
      sessionID: interruptedSession,
      limit: 100,
    })
    const interruptedToolPartsBeforeRestart = interruptedMessagesBeforeRestart.data.flatMap(
      (message) =>
        message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
    )
    expect(interruptedToolPartsBeforeRestart).toHaveLength(1)
    expect(interruptedToolPartsBeforeRestart[0]).toMatchObject({
      id: "call-restart-native-write",
      state: { status: "completed" },
    })
    const workerRequestsBeforeRestart = workerRequests.get(interruptedSession) ?? []
    expect(workerRequestsBeforeRestart).toHaveLength(2)
    expect(JSON.stringify(workerRequestsBeforeRestart[1]?.prompt)).toContain(
      `receipt written: ${RECEIPT}`,
    )
    expect(
      effectsForPlan(interruptedPlanID).filter(
        (effect) => effect.kind === "verify:restart-receipt",
      ),
    ).toHaveLength(1)
    expect(
      fixture.provider.requests.filter((request) => request.sessionID === interruptedSession),
    ).toHaveLength(2)

    const { Service } = await import("@opencode/client/service")
    const discoveredBeforeRestart = await Service.discover({ version: fixture.version })
    expect(discoveredBeforeRestart).toMatchObject({ url: fixture.endpoint })
    await lifecycle.restart()
    expect(await client.server.info()).toMatchObject({ version: fixture.version, pid: process.pid })
    expect(await Service.discover({ version: fixture.version })).toMatchObject({
      url: fixture.endpoint,
      auth: undefined,
    })
    const recoveredRequests = await waitFor(() => {
      const requests = workerRequests.get(interruptedSession) ?? []
      return requests.length >= 3 ? requests : undefined
    }, "the native recovery request on the original worker session")
    expect(JSON.stringify(recoveredRequests[2]?.prompt)).toContain(`receipt written: ${RECEIPT}`)
    const recoveredAttempt = attemptForTask(interruptedPlanID, interruptedTask)
    expect(recoveredAttempt).toMatchObject({
      id: retainedAttempt.id,
      session_id: interruptedSession,
      workspace: retainedAttempt.workspace,
      base_commit: retainedAttempt.base_commit,
    })
    expect(readFileSync(`${retainedAttempt.workspace}/${RECEIPT_PATH}`, "utf8")).toBe(RECEIPT)
    expect(readFileSync(`${retainedAttempt.workspace}/${INDEPENDENT_FILE}`, "utf8")).toBe(
      "retained native work",
    )
    await client.experimental.session.wait({ sessionID: interruptedSession })

    const acceptedPlan = await waitFor(() => {
      const plan = planState(interruptedPlanID)
      return plan?.state === "accepted" ? plan : undefined
    }, "ordinary verification and acceptance of the resumed attempt")
    expect(acceptedPlan).toMatchObject({ state: "accepted", reason: null })
    const acceptedAttempt = attemptForTask(interruptedPlanID, interruptedTask)
    if (!acceptedAttempt) throw new Error("The resumed attempt disappeared before acceptance")
    const acceptedArtifact = acceptedAttempt.artifact
    const acceptedWorkspace = acceptedAttempt.workspace
    expect(acceptedAttempt).toMatchObject({
      id: retainedAttempt.id,
      task_id: interruptedTask,
      session_id: interruptedSession,
      workspace: retainedAttempt.workspace,
      base_commit: retainedAttempt.base_commit,
      state: "accepted",
    })
    await assertNativeWorkerBinding(client, acceptedAttempt, owner.projectID)

    expect(
      states()
        .map((row) => row.state)
        .filter((state) => state !== "settled"),
    ).toEqual(["submitted", "complete"])
    expect(
      withDatabase((db) =>
        db
          .query(
            "SELECT count(*) AS n FROM runner_transitions WHERE plan_id=? AND event='ATTEMPT_RESUMED' AND json_extract(payload,'$.kind')='missing-result'",
          )
          .get(interruptedPlanID),
      ),
    ).toEqual({ n: 0 })
    const completionRows = states()
    expect(completionRows).toHaveLength(2)
    expect(completionRows[0]).toMatchObject({ state: "submitted", route_state: "awaiting_packet" })
    expect(completionRows[1]).toMatchObject({ state: "complete", route_state: "passed" })
    expect(JSON.parse(completionRows[0]!.verdict!).outcome.status).toBe("task-accepted")
    expect(completionRows[1]!.input_id).not.toBe(completionRows[0]!.input_id)
    expect(JSON.parse(completionRows[1]!.packet!).worked).toContain("requested receipt")
    expect(states().at(-1)?.input_id).toBe(acceptedAttempt.message_id)
    const interruptedEffects = effectsForPlan(interruptedPlanID)
    expect(interruptedEffects).toContainEqual(
      expect.objectContaining({
        attempt_id: retainedAttempt.id,
        kind: "verify:restart-receipt",
        state: "completed",
      }),
    )
    expect(
      interruptedEffects
        .filter((effect) => effect.attempt_id !== null)
        .every((effect) => effect.attempt_id === retainedAttempt.id),
    ).toBe(true)
    const independentAttempt = attemptForTask(independentPlanID, independentTask)
    if (!independentAttempt) throw new Error("The independent attempt disappeared")
    const independentArtifact = independentAttempt.artifact
    const independentWorkspace = independentAttempt.workspace
    await assertNativeWorkerBinding(client, independentAttempt, owner.projectID)
    const independentEffects = effectsForPlan(independentPlanID)
    expect(independentEffects).toContainEqual(
      expect.objectContaining({
        attempt_id: independentAttempt.id,
        kind: "verify:restart-independent-receipt",
        state: "completed",
      }),
    )
    expect(
      independentEffects
        .filter((effect) => effect.attempt_id !== null)
        .every((effect) => effect.attempt_id === independentAttempt.id),
    ).toBe(true)
    expect(independentAttempt.session_id).toBe(independentSession)
    expect(independentAttempt.session_id).not.toBe(acceptedAttempt.session_id)

    expect(
      fixture.provider.toolEffects.filter((effect) => effect.sessionID === interruptedSession),
    ).toHaveLength(2)
    expect(
      fixture.provider.toolEffects.filter((effect) => effect.sessionID === independentSession),
    ).toHaveLength(1)
    expect(
      fixture.provider.requests.filter((request) => request.sessionID === interruptedSession),
    ).toHaveLength(4)
    expect(
      fixture.provider.requests
        .filter(
          (request) =>
            request.sessionID === interruptedSession || request.sessionID === independentSession,
        )
        .every(
          (request) => request.providerID === "lazers-native-test" && request.modelID === "fixture",
        ),
    ).toBe(true)
    const interruptedMessages = await client.message.list({
      sessionID: interruptedSession,
      limit: 100,
    })
    const finalInterruptedToolParts = interruptedMessages.data.flatMap((message) =>
      message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
    )
    expect(finalInterruptedToolParts).toHaveLength(2)
    expect(finalInterruptedToolParts.map((part) => [part.id, part.state.status]).sort()).toEqual([
      ["call-restart-native-write", "completed"],
      ["call-restart-resumed-work", "completed"],
    ])
    const interruptedTaskReads = fixture.provider.toolExecutions.filter(
      (execution) => execution.tool === "lz-get-task" && execution.sessionID === interruptedSession,
    )
    const independentTaskReads = fixture.provider.toolExecutions.filter(
      (execution) => execution.tool === "lz-get-task" && execution.sessionID === independentSession,
    )
    expect(interruptedTaskReads.length).toBeGreaterThanOrEqual(2)
    expect(independentTaskReads.length).toBeGreaterThanOrEqual(2)
    expect(
      interruptedTaskReads.every(
        (execution) =>
          (execution.content ?? "").includes(interruptedTask) &&
          (execution.content ?? "").includes(
            "Preserve work made before an interrupted native model request",
          ),
      ),
    ).toBe(true)
    expect(
      independentTaskReads.every(
        (execution) =>
          (execution.content ?? "").includes(independentTask) &&
          (execution.content ?? "").includes("Complete a separate eligible native task"),
      ),
    ).toBe(true)
    expect(
      fixture.provider.toolExecutions.filter((execution) => execution.tool === WRITE_TOOL),
    ).toHaveLength(3)
    expect(fixture.provider.unclassifiedRequests).toEqual([])
    expect(fixture.provider.unscriptedRequests).toEqual([])

    if (!acceptedArtifact || !independentArtifact)
      throw new Error("Accepted attempts have no recorded artifacts")
    for (const check of [
      {
        artifact: acceptedArtifact,
        workspace: acceptedWorkspace,
        file: RECEIPT_PATH,
        expected: RECEIPT,
        baseCommit: acceptedAttempt.base_commit,
      },
      {
        artifact: independentArtifact,
        workspace: independentWorkspace,
        file: INDEPENDENT_FILE,
        expected: INDEPENDENT_CONTENT,
        baseCommit: independentAttempt.base_commit,
      },
    ]) {
      expect(
        (await $`git -C ${check.workspace} show -s --format=%s ${check.artifact}`.text()).trim(),
      ).toBe("feat(test): write the native receipt")
      expect((await $`git -C ${check.workspace} rev-parse ${check.artifact}^`.text()).trim()).toBe(
        check.baseCommit,
      )
      const pathspec = `${check.artifact}:${check.file}`
      expect(await $`git -C ${fixture.root} show ${pathspec}`.text()).toBe(check.expected)
    }
    const retainedPath = `${acceptedWorkspace}/${INDEPENDENT_FILE}`
    expect(existsSync(retainedPath)).toBe(true)
    rmSync(`${acceptedWorkspace}/${INDEPENDENT_FILE}`)
    expect(existsSync(`${acceptedWorkspace}/${RECEIPT_PATH}`)).toBe(true)
    rmSync(`${acceptedWorkspace}/${RECEIPT_PATH}`)
    const retainedPathCheck =
      await $`git -C ${acceptedWorkspace} ls-tree -r --name-only ${acceptedArtifact} ${INDEPENDENT_FILE}`.text()
    expect(retainedPathCheck.trim()).toBe("")
    expect(existsSync(`${independentWorkspace}/${INDEPENDENT_FILE}`)).toBe(true)
    rmSync(`${independentWorkspace}/${INDEPENDENT_FILE}`)
  })
})
