import { defineSource } from "../source.ts"
import {
  ATTEMPT_AGENT_PROJECTION,
  ATTEMPT_AGENT_TABLE,
} from "../../trajectory/attempt-agent-schema.ts"
import {
  agentAttemptColumns,
  agentAttemptStatusColumns,
  type AgentAttemptsFilter,
} from "./trajectory-agent-attempts-ref.ts"

async function authorize(
  input: AgentAttemptsFilter,
  context: import("../source.ts").StreamContext,
) {
  if (
    !input.sessionID ||
    typeof input.agentID !== "string" ||
    !input.agentID.length ||
    input.agentID.length > 200 ||
    !context.assertAction
  )
    throw new Error("Trajectory scope is unavailable")
  await context.assertAction(input.sessionID, "lz-inspect-trajectory")
  return { ...input, projectDirectory: context.projectDirectory }
}

export const trajectoryAgentAttemptsSource = defineSource({
  name: "trajectory.agent-attempts",
  table: ATTEMPT_AGENT_TABLE,
  tables: [ATTEMPT_AGENT_TABLE],
  key: ["id"],
  orders: {
    newest: [
      { column: "started_at", direction: "desc" },
      { column: "id", direction: "desc" },
    ],
  },
  authorize,
  filter(input: AgentAttemptsFilter) {
    return {
      where: "project_directory = ? AND agent_id = ?",
      params: [input.projectDirectory, input.agentID],
    }
  },
  columns: agentAttemptColumns,
})

export const trajectoryAgentAttemptStatusSource = defineSource({
  name: "trajectory.agent-attempt-status",
  table: "projection_state",
  key: ["name"],
  orders: { name: [{ column: "name", direction: "asc" }] },
  authorize,
  filter(_input: AgentAttemptsFilter) {
    return { where: "name = ? AND scope = ''", params: [ATTEMPT_AGENT_PROJECTION] }
  },
  columns: agentAttemptStatusColumns,
})
