import { z } from "zod"

/** Native agent IDs are kept verbatim; eligibility is checked against OpenCode at dispatch. */
export const WorkerAgent = z.string().min(1).max(200)
export type WorkerAgent = z.infer<typeof WorkerAgent>

const PACKAGED_WORKERS = new Set(["lazers-implementor", "auditor"])

/** The two historical LAZERS roles. This is not a managed-attempt ownership check. */
export function isWorkerAgent(value: unknown): value is WorkerAgent {
  return typeof value === "string" && PACKAGED_WORKERS.has(value)
}

export function workerAgent(value?: unknown): WorkerAgent {
  return value === undefined ? "lazers-implementor" : WorkerAgent.parse(value)
}

/** Read the exact selected native ID frozen in an attempt policy, including legacy built-ins. */
export function attemptWorkerAgent(policy: string): WorkerAgent | undefined {
  try {
    const agent = (JSON.parse(policy) as { agent?: unknown } | null)?.agent
    const parsed = WorkerAgent.safeParse(agent)
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/** Ownership requires the exact policy ID; a registered custom agent name alone is not proof. */
export function matchesAttemptWorkerAgent(agent: unknown, policy: string): boolean {
  return typeof agent === "string" && attemptWorkerAgent(policy) === agent
}
