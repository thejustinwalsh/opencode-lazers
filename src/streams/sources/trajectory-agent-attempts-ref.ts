import { sourceRef } from "../source.ts"
import type { Columns } from "../frame.ts"

export type AgentAttemptsFilter = { sessionID: string; projectDirectory: string; agentID: string }
export const agentAttemptColumns = {
  id: "text",
  task_id: "text",
  plan_id: "text",
  started_at: "int",
  agent_id: "text",
} as const satisfies Columns
export const agentAttemptsRef = sourceRef<AgentAttemptsFilter, typeof agentAttemptColumns>({
  name: "trajectory.agent-attempts",
  columns: agentAttemptColumns,
})
export const agentAttemptStatusColumns = { name: "text", state: "text" } as const satisfies Columns
export const agentAttemptStatusRef = sourceRef<
  AgentAttemptsFilter,
  typeof agentAttemptStatusColumns
>({
  name: "trajectory.agent-attempt-status",
  columns: agentAttemptStatusColumns,
})
