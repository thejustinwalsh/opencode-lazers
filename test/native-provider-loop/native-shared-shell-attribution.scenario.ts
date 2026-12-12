import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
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
  writeAndReport,
} from "./native-scheduler-support.ts"

const RECEIPT = "completed while the Architect shell stayed live"

test("shared native worker settles while an Architect shell uses the same checkout", async () => {
  await withNativeServer(async (client, fixture) => {
    const location = { directory: fixture.root }
    const dirtyPath = join(fixture.root, "pre-existing-dirty.txt")
    const dirtyContent = "preserve this before worker dispatch\n"
    await writeFile(dirtyPath, dirtyContent)

    let architectRequests = 0
    let workerCalls = 0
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
            id: "call-shared-shell-task",
            input: codeModeCall(
              TASK_TOOL,
              nativeTaskProposal({
                idempotencyKey: "native-shared-shell-attribution",
                objective: "Write one scoped receipt from a shared native worker",
                file: RECEIPT_PATH,
                verificationID: "shared-worker-receipt",
                content: RECEIPT,
              }),
            ),
          }
        if (architectRequests === 2) {
          taskID = resultOf(fixture.provider, TASK_TOOL).taskID
          if (!taskID) throw new Error("Shared worker task submission omitted its task ID")
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-shared-shell-plan",
            input: codeModeCall(PLAN_TOOL, {
              workerAgent: "implementor",
              ...nativePlanInput({
                requestID: "native-shared-shell-attribution-plan",
                title: "Shared shell attribution",
                objective: "Settle the worker independently of a known Architect shell",
                taskIDs: [taskID],
                verificationID: "shared-plan-check",
              }),
              workspaceMode: "shared",
              nodes: [{ taskID, revision: 1, workerAgent: "implementor" }],
            }),
          }
        }
        return { kind: "text", text: "The shared worker plan was admitted." }
      }
      if (request.agent === "implementor") {
        const id = taskID ?? resultOf(fixture.provider, TASK_TOOL).taskID
        if (!id) throw new Error("Shared worker request arrived without its task ID")
        const count = ++workerCalls
        if (count === 1)
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-shared-worker-result",
            input: readTaskCode(
              id,
              writeAndReport(WRITE_TOOL, {
                content: RECEIPT,
                file: RECEIPT_PATH,
              }).code,
            ),
          }
        if (count === 2)
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-shared-worker-packet",
            input: codeModeCall(IMPLEMENTATION_TOOL, { selfEvaluation: implementationPacket }),
          }
        if (count === 3) return { kind: "text", text: "Shared worker result passed exactly." }
      }
      throw new Error(
        `Unexpected scripted request ${request.agent}/${request.kind}; worker turn ${workerCalls}`,
      )
    })

    const owner = await client.session.create({
      location,
      agent: "architect",
      model: NATIVE_MODEL,
    })
    const gate = join(fixture.state, "release-architect-shell")
    const shell = await client.shell.create({
      location,
      cwd: fixture.root,
      command: `while [ ! -f '${gate}' ]; do sleep 0.1; done`,
      metadata: { sessionID: owner.id },
    })
    const shellRef = { id: shell.data.id, location }
    const readShell = async () => (await client.shell.get(shellRef)).data

    try {
      const confirmedShell = await waitFor(
        async () => {
          const current = await readShell()
          return current.status === "running" ? current : undefined
        },
        "the Architect shell to be running",
        5_000,
      )
      expect(confirmedShell.metadata.sessionID).toBe(owner.id)

      await client.session.prompt({
        sessionID: owner.id,
        text: "Submit the shared task and let the worker finish while my shell stays live.",
      })
      await client.experimental.session.wait({ sessionID: owner.id })
      const planID = resultOf(fixture.provider, PLAN_TOOL).planID
      if (!taskID || !planID) throw new Error("The shared plan omitted durable IDs")

      using database = new Database(`${fixture.dataDirectory}/tasks.sqlite`, {
        readonly: true,
        strict: true,
      })
      const accepted = database.query<
        { session_id: string; workspace: string; result_state: string; route_state: string },
        [string]
      >(`SELECT a.session_id,a.workspace,r.state AS result_state,r.route_state
           FROM runner_plans p JOIN runner_attempts a ON a.plan_id=p.id
           JOIN runner_task_results r ON r.attempt_id=a.id
          WHERE p.id=? AND p.state='accepted' AND a.state='accepted'`)
      const settled = await waitFor(
        () => accepted.get(planID) ?? undefined,
        "shared worker and plan settlement while the Architect shell remains live",
      )
      expect(settled).toMatchObject({
        workspace: fixture.root,
        result_state: "complete",
        route_state: "passed",
      })
      const completionReplies = fixture.provider.toolExecutions
        .filter(
          (entry) => entry.tool === IMPLEMENTATION_TOOL && entry.sessionID === settled.session_id,
        )
        .map((entry) => JSON.parse(JSON.parse(entry.content ?? "null")[0]?.text ?? "null"))
      expect(completionReplies.map((reply) => reply.status)).toEqual([
        "need-self-eval-packet",
        "passed",
      ])
      expect(await readShell()).toMatchObject({
        status: "running",
        metadata: { sessionID: owner.id },
      })
      expect(await Bun.file(dirtyPath).text()).toBe(dirtyContent)
      expect(await Bun.file(join(fixture.root, RECEIPT_PATH)).text()).toBe(RECEIPT)
    } finally {
      await writeFile(gate, "release\n")
      await waitFor(
        async () => (await readShell()).status !== "running" || undefined,
        "the fixture-owned Architect shell to exit",
        5_000,
      ).catch(() => client.shell.remove(shellRef))
    }
  })
})
