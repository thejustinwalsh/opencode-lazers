import { currentAgentID } from "../agents/names.ts"
import { z } from "zod"

/** Native agent IDs are kept verbatim; eligibility is checked against OpenCode at dispatch. */
export const WorkerAgent = z.string().min(1).max(200)
export type WorkerAgent = z.infer<typeof WorkerAgent>

const DEFAULT_WORKER_AGENT = "implementor" as const
const PACKAGED_WORKERS = new Set(["implementor", "auditor", "verifier"])

/** Packaged LAZERS roles. This is not a managed-attempt ownership check. */
export function isWorkerAgent(value: unknown): value is WorkerAgent {
  return typeof value === "string" && PACKAGED_WORKERS.has(currentAgentID(value))
}

export function workerAgent(value?: unknown): WorkerAgent {
  return value === undefined ? DEFAULT_WORKER_AGENT : WorkerAgent.parse(value)
}

export function plannedWorkerAgent(plan: { workerAgent?: string }, node: { workerAgent?: string }) {
  return workerAgent(node.workerAgent ?? plan.workerAgent)
}

function readObject(json: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(json)
    if (typeof value === "object" && value !== null && !Array.isArray(value))
      return value as Record<string, unknown>
  } catch {
    // Invalid persisted content cannot establish an identity.
  }
}

/**
 * The frozen selection wins. Consumers that support historical default selection must supply
 * the owning plan body; a missing attempt field alone is not evidence of the Implementor role.
 */
export function attemptWorkerAgent(policy: string, planBody?: string): WorkerAgent | undefined {
  const parsedPolicy = readObject(policy)
  if (!parsedPolicy) return undefined
  if (Object.hasOwn(parsedPolicy, "agent")) {
    const parsedAgent = WorkerAgent.safeParse(parsedPolicy.agent)
    return parsedAgent.success ? parsedAgent.data : undefined
  }
  const plan = planBody === undefined ? undefined : readObject(planBody)
  if (plan && !Object.hasOwn(plan, "workerAgent")) return "lazers-implementor"
  if (plan?.workerAgent === "lazers-implementor") return plan.workerAgent
}

/** Ownership requires the exact policy ID; a registered custom agent name alone is not proof. */
export function matchesAttemptWorkerAgent(
  agent: unknown,
  policy: string,
  planBody?: string,
): boolean {
  return typeof agent === "string" && attemptWorkerAgent(policy, planBody) === agent
}

export function workerTaskAssignment(
  agent: string,
  taskID: string,
  workspace: string,
  repair?: { defect: string; interrupted: boolean } | null,
) {
  const task = `task ${taskID} in ${workspace}`
  const read =
    "Fetch the task and source bundle with lz-get-task. Preserve useful work in the assigned workspace."
  const defect = repair
    ? ` ${repair.interrupted ? "Continue the interrupted repair. " : ""}Reported defect: ${repair.defect}.`
    : ""
  switch (currentAgentID(agent)) {
    case "architect":
      return `Work on ${task} as the bound Architect. ${read}${defect} Make the task's scoped decision or implementation and return the result required by the task contract. Use the assigned completion tool before ending the turn; do not dispatch a separate worker for this task.`
    case "auditor":
      return `Audit ${task}. ${read}${defect} Check the assigned behavior against its contract. Report demonstrated findings with evidence. Commit any in-scope fixes and hand the result back for runtime checks.`
    case "verifier":
      return `Verify ${task} in the running product. ${read}${defect} Exercise the assigned scenarios and report expected and observed behavior with evidence.`
    case "implementor":
      return `${repair ? "Repair" : "Implement"} ${task}. ${read}${defect} Deliver the task's Done-when outcome. Commit the result and hand it back for runtime checks.`
    default:
      return `Carry out ${task} as ${agent}. ${read}${defect} Follow your role instructions and return the result required by the task contract.`
  }
}
