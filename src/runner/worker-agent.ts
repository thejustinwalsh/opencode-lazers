import { z } from "zod"

/** Native agent IDs are kept verbatim; eligibility is checked against OpenCode at dispatch. */
export const WorkerAgent = z.string().min(1).max(200)
export type WorkerAgent = z.infer<typeof WorkerAgent>

const DEFAULT_WORKER_AGENT = "lazers-implementor" as const
const PACKAGED_WORKERS = new Set(["lazers-implementor", "auditor"])
const HistoricalImplementorPolicy = z.object({
  model: z.strictObject({
    providerID: z.string().min(1),
    id: z.string().min(1),
    variant: z.string().optional(),
  }),
  repairAttempt: z.boolean(),
})

/** The two historical LAZERS roles. This is not a managed-attempt ownership check. */
export function isWorkerAgent(value: unknown): value is WorkerAgent {
  return typeof value === "string" && PACKAGED_WORKERS.has(value)
}

export function workerAgent(value?: unknown): WorkerAgent {
  return value === undefined ? DEFAULT_WORKER_AGENT : WorkerAgent.parse(value)
}

/**
 * Read the selected native ID frozen in an attempt policy. Before agent selection was stored,
 * only the original Implementor role is recoverable, and only from a valid legacy policy shape.
 */
export function attemptWorkerAgent(policy: string): WorkerAgent | undefined {
  let value: unknown
  try {
    value = JSON.parse(policy)
  } catch {
    return undefined
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const parsedPolicy = value as Record<string, unknown>
  if (Object.hasOwn(parsedPolicy, "agent")) {
    const parsedAgent = WorkerAgent.safeParse(parsedPolicy.agent)
    return parsedAgent.success ? parsedAgent.data : undefined
  }
  return HistoricalImplementorPolicy.safeParse(parsedPolicy).success
    ? DEFAULT_WORKER_AGENT
    : undefined
}

/** Ownership requires the exact policy ID; a registered custom agent name alone is not proof. */
export function matchesAttemptWorkerAgent(agent: unknown, policy: string): boolean {
  return typeof agent === "string" && attemptWorkerAgent(policy) === agent
}
