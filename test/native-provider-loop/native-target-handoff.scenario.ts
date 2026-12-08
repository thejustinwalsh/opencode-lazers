import { expect, test } from "bun:test"
import { $ } from "bun"
import { serveTestGitHubRemote } from "../../src/runner/integration/test-github-remote.ts"
import { WRITE_TOOL, type CapturedRequest } from "./native-host.fixture.ts"
import { withNativeServer } from "./native-server.fixture.ts"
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

const finished = { kind: "text", text: "End of turn." } as const

const tool = (name: string, input: unknown, id: string) => ({
  kind: "tool" as const,
  name: EXECUTE_TOOL,
  id,
  input: codeModeCall(name, input),
})

test("native target handoff survives worker interruption and restart", async () => {
  const origin = "https://github.com/example/lazers-native.git"
  await withNativeServer(
    async (client, fixture, lifecycle) => {
      const base = (await $`git -C ${fixture.root} rev-parse HEAD`.text()).trim()
      await $`git -C ${fixture.root} branch feature/native-target ${base}`

      const owner = await client.session.create({
        location: { directory: fixture.root },
        agent: "architect",
        model: NATIVE_MODEL,
      })
      const proposal = nativeTaskProposal({
        idempotencyKey: "native-target-handoff",
        objective: "Deliver a task through its selected pull-request target",
        file: "target-receipt.txt",
        verificationID: "target-receipt",
        content: "target receipt",
      })
      let architectRequests = 0
      let taskID: string | undefined
      let planID: string | undefined
      let workerSession: string | undefined
      let readAfterRestart = false
      const workerRequests: CapturedRequest[] = []
      const pausedReply = fixture.provider.deferReply()
      const completed = (id: string) =>
        fixture.provider.toolExecutions.some(
          (execution) => execution.callID === id && execution.status === "completed",
        )

      fixture.provider.respondWith((request) => {
        if (request.kind !== "primary") return finished
        if (request.agent === "implementor") {
          workerSession = request.sessionID
          workerRequests.push(request)
          if (workerRequests.length === 1)
            return {
              kind: "tool",
              name: EXECUTE_TOOL,
              id: "target-implementation",
              input: writeAndReport(WRITE_TOOL, {
                file: "target-receipt.txt",
                content: "target receipt",
              }),
            }
          if (workerRequests.length === 2) return pausedReply.promise
          if (workerRequests.length === 3) {
            if (!taskID)
              throw new Error("The native worker was routed before its task ID was recorded")
            return {
              kind: "tool",
              name: EXECUTE_TOOL,
              id: "target-restart-packet",
              input: readTaskCode(
                taskID,
                `return await tools[${JSON.stringify(IMPLEMENTATION_TOOL)}](${JSON.stringify({ selfEvaluation: implementationPacket })});`,
              ),
            }
          }
          return finished
        }
        if (request.agent !== "architect") return finished
        if (readAfterRestart) {
          if (!taskID) throw new Error("The retained task ID was lost before the restart read")
          readAfterRestart = false
          return tool("lz-get-task", { taskID, format: "structured" }, "read-target-after-restart")
        }
        architectRequests += 1
        if (!completed("target-task"))
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "target-task",
            input: codeModeCall(TASK_TOOL, proposal),
          }
        taskID = resultOf(fixture.provider, TASK_TOOL).taskID
        if (!taskID) throw new Error("The native target task submission omitted its ID")
        if (!completed("target-plan"))
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "target-plan",
            input: codeModeCall(PLAN_TOOL, {
              ...nativePlanInput({
                requestID: "native-target-plan",
                title: "Selected PR target",
                objective: proposal.objective,
                taskIDs: [taskID],
                verificationID: "target-plan-check",
              }),
              draft: true,
            }),
          }
        planID = resultOf(fixture.provider, PLAN_TOOL).planID
        if (!planID) throw new Error("The native target plan submission omitted its ID")
        if (!completed("bind-target"))
          return tool(
            "lz-plan-command",
            {
              requestID: "native-target-bind",
              action: "integration-target",
              planID,
              targetBranch: "feature/native-target",
              expectedTargetHead: base,
              targetBaseBranch: "main",
              targetBaseRevision: base,
              targetTaskIDs: [taskID],
              targetRemote: "origin",
              landingTaskID: taskID,
              mergePolicy: "manual",
              stackPolicy: "independent",
              reason: "Bind the task to the reviewed local PR target.",
            },
            "bind-target",
          )
        if (!completed("run-target"))
          return tool(
            "lz-plan-command",
            {
              requestID: "native-target-run",
              action: "run",
              planID,
              reason: "Start the routed worker after target selection.",
            },
            "run-target",
          )
        return finished
      })

      await client.session.prompt({
        sessionID: owner.id,
        text: "Create a draft task, bind its reviewed PR target, and run it.",
      })

      const firstWorker = await waitFor(
        () => (workerRequests.length >= 1 ? workerRequests[0] : undefined),
        "the routed Implementor request",
      )
      const firstPrompt = JSON.stringify(firstWorker?.prompt)
      expect(firstPrompt).toContain("Landing target feature/native-target → main")
      expect(firstPrompt).toContain("origin=github.com/example/lazers-native")
      expect(firstPrompt).toContain("landing owner this task")
      expect(firstPrompt).toContain("merge manual")
      await waitFor(
        () => (workerRequests.length >= 2 ? workerRequests[1] : undefined),
        "the retained worker turn",
      )

      if (!workerSession) throw new Error("The Implementor session was not recorded")
      await client.session.interrupt({ sessionID: workerSession })
      pausedReply.settle({ kind: "text", text: "The native worker turn was interrupted." })
      await client.experimental.session.wait({ sessionID: workerSession })
      await lifecycle.restart()
      readAfterRestart = true
      await client.session.prompt({
        sessionID: owner.id,
        text: "Read the retained task and its current delivery target after restart.",
      })
      await client.experimental.session.wait({ sessionID: owner.id })

      const retained = resultOf(fixture.provider, "lz-get-task") as {
        status?: string
        execution?: { handoff?: { target?: Record<string, unknown> } }
      }
      expect(retained).toMatchObject({
        status: "found",
        execution: {
          handoff: {
            target: {
              branch: "feature/native-target",
              baseBranch: "main",
              remote: "origin",
              repository: "github.com/example/lazers-native",
              landingTaskID: taskID,
              mergePolicy: "manual",
              stackPolicy: "independent",
            },
          },
        },
      })
      expect(architectRequests).toBeGreaterThanOrEqual(4)
      expect(planID).toBeDefined()
    },
    undefined,
    "sample",
    { remoteURL: origin, setup: async (root) => serveTestGitHubRemote(root) },
  )
})
