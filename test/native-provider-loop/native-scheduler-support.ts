import { expect } from "bun:test"
import type { OpenCodeClient } from "@opencode/client/promise"
import { keyedProposal } from "../proposal.ts"
import type { ScriptedProvider } from "./native-host.fixture.ts"

export const EXECUTE_TOOL = "execute"
export const PLAN_TOOL = "lz-submit-plan"
export const TASK_TOOL = "lz-submit-task"
export const NATIVE_MODEL = { providerID: "lazers-native-test", id: "fixture" }

export async function assertNativeWorkerBinding(
  client: OpenCodeClient,
  attempt: {
    id: string
    task_id: string
    session_id: string
    message_id: string
    workspace: string
  },
  owner: { id: string; projectID: string },
) {
  const session = await client.session.get({ sessionID: attempt.session_id })
  // Workers are native children of the plan owner: the host renders them as subagent
  // sessions — no composer to derail a running worker.
  expect(session.parentID).toBe(owner.id)
  expect(session).toMatchObject({
    id: attempt.session_id,
    projectID: owner.projectID,
    agent: "implementor",
    model: NATIVE_MODEL,
    location: { directory: attempt.workspace },
    metadata: { lazersAttemptID: attempt.id },
  })
  const messages = await client.message.list({ sessionID: attempt.session_id, limit: 100 })
  const inputs = messages.data.filter(
    (message) => message.type === "user" && message.id === attempt.message_id,
  )
  expect(inputs).toHaveLength(1)
  const input = inputs[0]
  if (input?.type !== "user") throw new Error("The assigned native input is not a user message")
  expect(input.text).toContain(attempt.task_id)
}

export type ToolReceipt = {
  taskID?: string
  planID?: string
}

export function resultOf(provider: ScriptedProvider, tool: string, occurrence = 0): ToolReceipt {
  const execution = provider.toolExecutions.filter((item) => item.tool === tool)[occurrence]
  expect(execution, `expected a real ${tool} tool execution`).toBeDefined()
  expect(execution?.status, `${tool} tool status: ${execution?.error ?? execution?.content}`).toBe(
    "completed",
  )
  const content: unknown = JSON.parse(execution?.content ?? "null")
  const candidates = Array.isArray(content)
    ? content.flatMap((part) =>
        part && typeof part === "object" && "text" in part && typeof part.text === "string"
          ? [part.text]
          : [],
      )
    : [typeof content === "string" ? content : JSON.stringify(content)]
  for (const candidate of candidates.toReversed()) {
    try {
      const value: unknown = JSON.parse(candidate)
      if (value && typeof value === "object") return value as ToolReceipt
    } catch {
      // Tool results can include Code Mode repair guidance before their JSON receipt.
    }
  }
  throw new Error(`The native ${tool} result did not contain a JSON receipt`)
}

export async function waitFor<A>(
  read: () => A | undefined | Promise<A | undefined>,
  label: string,
  timeoutMs = 30_000,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await read()
    if (result !== undefined) return result
    await Bun.sleep(20)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

export function nativeTaskProposal(input: {
  idempotencyKey: string
  objective: string
  file: string
  verificationID: string
  content: string
}) {
  const { idempotencyKey, objective, file, verificationID, content } = input
  return {
    ...keyedProposal(idempotencyKey),
    objective,
    exclusions: ["Do not modify tracked repository files"],
    constraints: ["Write the receipt only with the registered native tool"],
    writeScope: [file],
    context: [{ reference: "README.md", revision: null }],
    acceptance: [
      {
        id: "receipt-exists",
        assertion: "The native worker wrote the scoped receipt exactly once",
        evidence: [{ kind: "verification" as const, verificationID }],
      },
    ],
    requirements: {
      capabilities: ["filesystem"],
      skills: [],
      risk: "low" as const,
      policyReference: "AGENTS.md",
    },
    verification: [
      {
        id: verificationID,
        command: `test "$(cat ${file})" = "${content}"`,
      },
    ],
    limits: {
      maxTokens: 20_000,
      maxEstimatedCostUsd: 2,
      maxElapsedMs: 1_200_000,
      maxToolCalls: 40,
      maxProviderRetries: 2,
      maxRepairAttempts: 0,
    },
  }
}

export function nativePlanInput(input: {
  requestID: string
  title: string
  objective: string
  taskIDs: string[]
  verificationID: string
}) {
  const { requestID, title, objective, taskIDs, verificationID } = input
  return {
    requestID,
    title,
    objective,
    workspaceMode: "isolated",
    nodes: taskIDs.map((taskID) => ({ taskID, revision: 1 })),
    dependencies: [],
    integrationOrder: taskIDs,
    verification: [{ id: verificationID, command: "true" }],
    acceptance: [
      {
        id: "plan-verified",
        assertion: "The admitted plan passed its native checkout verification",
        evidence: [{ kind: "verification" as const, verificationID }],
      },
    ],
  }
}

export function codeModeCall(tool: string, input: unknown) {
  return {
    code: `return await tools["${tool}"](${JSON.stringify(input)});`,
  }
}

/** Read the durable task contract in the worker turn before doing scoped work. */
export function readTaskCode(taskID: string, body: string) {
  return {
    code: `const task = await tools["lz-get-task"]({taskID:${JSON.stringify(taskID)},format:"structured"});${body}`,
  }
}

export const IMPLEMENTATION_TOOL = "lz-complete-implementation"
export const implementationResult = {
  summary: "Wrote the scoped receipt",
  evidence: ["Observed the write tool confirmation in the assigned worktree"],
  commitMessage: "feat(test): write the native receipt",
}
export const implementationPacket = {
  worked: "The requested receipt was written in the assigned worktree.",
  wentWrong: "The first check found an incorrect receipt where applicable.",
  struggled: "The worker used the returned check evidence to correct the work.",
  recommendations: "No further implementation work is needed for this candidate.",
}

/** The worker writes, then submits its own result in the same native Code Mode call. */
export function writeAndReport(tool: string, input: unknown) {
  const file =
    input && typeof input === "object" && "file" in input && typeof input.file === "string"
      ? input.file
      : undefined
  const result = {
    ...implementationResult,
    commitPaths: file ? [file] : [],
    leaveUncommittedPaths: [],
  }
  return {
    code: `const receipt = await tools[${JSON.stringify(tool)}](${JSON.stringify(input)}); const result = await tools[${JSON.stringify(IMPLEMENTATION_TOOL)}](${JSON.stringify(result)}); return { receipt, result };`,
  }
}

export function submitSelfEvaluation(packet = implementationPacket) {
  return codeModeCall(IMPLEMENTATION_TOOL, {
    ...implementationResult,
    selfEvaluation: packet,
  })
}
