import { assign, createMachine, transition } from "xstate"
import type { NodeRow } from "./store.ts"

/** Current blocked-plan context; diagnostic wording is not transition authority. */
export type PlanWait = { kind: "worker-background"; attemptID: string }
export function planWaitOf(json: string | null | undefined): PlanWait | undefined {
  try {
    const value = json ? JSON.parse(json) : undefined
    return value?.kind === "worker-background" && typeof value.attemptID === "string"
      ? value
      : undefined
  } catch {
    return undefined
  }
}

type WorkNode = Pick<NodeRow, "task_id" | "state" | "reason">
export type PlanWorkFacts = {
  nodes: readonly WorkNode[]
  selected: number
  outstanding: number
  reservations: number
  paused: boolean
  reason?: string | null
}
export type PlanWorkDecision =
  | { kind: "dispatch" | "active" | "reservations" | "finish" | "cancel" }
  | { kind: "blocked"; taskID: string; reason: string }
  | { kind: "wait"; wake: "dispatch-unpaused" | "queue-review" }

type WorkEvent = { type: string; work?: PlanWorkFacts }
const failedNode = (work: PlanWorkFacts) =>
  work.nodes.find((node) => ["failed", "exhausted", "blocked"].includes(node.state))
const workGuards = {
  dispatch: ({ event }: { event: WorkEvent }) =>
    Boolean(event.work && !event.work.paused && event.work.selected),
  active: ({ event }: { event: WorkEvent }) => Boolean(event.work?.outstanding),
  reservations: ({ event }: { event: WorkEvent }) =>
    Boolean(event.work && !event.work.paused && event.work.reservations),
  failed: ({ event }: { event: WorkEvent }) => Boolean(event.work && failedNode(event.work)),
  cancelled: ({ event }: { event: WorkEvent }) =>
    Boolean(
      event.work &&
      event.work.nodes.length &&
      event.work.nodes.every((node) => node.state === "cancelled"),
    ),
  settled: ({ event }: { event: WorkEvent }) =>
    Boolean(event.work && event.work.nodes.length > 0 && planWorkSettled(event.work.nodes)),
  cancelledTaskHold: ({ event }: { event: WorkEvent }) =>
    Boolean(
      event.work?.nodes.some(
        (node) =>
          node.state === "cancelled" && event.work?.reason?.startsWith(`Task ${node.task_id}: `),
      ),
    ),
}
const decision = (kind: Exclude<PlanWorkDecision["kind"], "blocked" | "wait">) =>
  assign({ decision: () => ({ kind }) as PlanWorkDecision })
// This is the plan machine's ordered choice, not a second persisted workflow.
// Reservations and working siblings are waits, never plan-wide failures.
const workTransitions = [
  { guard: "dispatch", actions: decision("dispatch") },
  { guard: "active", actions: decision("active") },
  { guard: "reservations", actions: decision("reservations") },
  {
    guard: "failed",
    actions: assign({
      decision: ({ event }: { event: WorkEvent }): PlanWorkDecision => {
        const node = failedNode(event.work!)!
        return { kind: "blocked", taskID: node.task_id, reason: node.reason ?? node.state }
      },
    }),
  },
  { guard: "cancelled", actions: decision("cancel") },
  { guard: "settled", actions: decision("finish") },
  {
    actions: assign({
      decision: ({ event }: { event: WorkEvent }): PlanWorkDecision => ({
        kind: "wait",
        wake: event.work?.paused ? "dispatch-unpaused" : "queue-review",
      }),
    }),
  },
]

const planStates = {
  draft: { on: { running: "running", blocked: "blocked", cancelling: "cancelling" } },
  running: {
    on: {
      running: "running",
      EVALUATE_WORK: workTransitions,
      blocked: "blocked",
      accepted: "accepted",
      cancelling: "cancelling",
    },
  },
  blocked: {
    on: {
      RECONCILE_WORK: { target: "running", guard: "cancelledTaskHold" },
      EVALUATE_WORK: { guard: "cancelled", actions: decision("cancel") },
      blocked: "blocked",
      running: "running",
      accepted: "accepted",
      cancelling: "cancelling",
    },
  },
  accepted: {
    on: {
      accepted: "accepted",
      running: "running",
      blocked: "blocked",
      cleaning: "cleaning",
      cancelling: "cancelling",
    },
  },
  cancelling: { on: { cancelled: "cancelled", blocked: "blocked", cancelling: "cancelling" } },
  cancelled: { on: { running: "running", blocked: "blocked", cancelled: "cancelled" } },
  failed: { on: { running: "running", blocked: "blocked", cancelling: "cancelling" } },
  cleaning: {
    on: {
      cancelling: "cancelling",
      "cleanup-blocked": "cleanup-blocked",
      integrated: "integrated",
      blocked: "blocked",
    },
  },
  "cleanup-blocked": {
    on: {
      "cleanup-blocked": "cleanup-blocked",
      cleaning: "cleaning",
      integrated: "integrated",
      blocked: "blocked",
      running: "running",
      cancelling: "cancelling",
    },
  },
  integrated: { type: "final" },
} as const

export const planMachine = createMachine(
  {
    id: "runner-plan",
    initial: "draft",
    context: {} as { decision?: PlanWorkDecision },
    states: planStates,
  },
  { guards: workGuards },
)

export type PlanLifecycleState = keyof typeof planStates

/** Evaluate observed facts through the same machine registered for persisted transitions. */
export function planWorkDecision(
  work: PlanWorkFacts,
  value: PlanLifecycleState,
): PlanWorkDecision | undefined {
  const state = planMachine.resolveState({
    value,
    context: {},
  })
  return transition(planMachine, state, { type: "EVALUATE_WORK", work })[0].context.decision!
}

export function reconcilePlanWork(
  state: PlanLifecycleState,
  work: PlanWorkFacts,
): PlanLifecycleState {
  const current = planMachine.resolveState({
    value: state,
    context: {},
  })
  return transition(planMachine, current, { type: "RECONCILE_WORK", work })[0]
    .value as PlanLifecycleState
}

/** Cancelled tasks retain their history and work; they are not inputs to the combined artifact. */
export function remainingIntegrationOrder(
  order: readonly string[],
  nodes: readonly WorkNode[],
): string[] {
  const cancelled = new Set(
    nodes.filter((node) => node.state === "cancelled").map((node) => node.task_id),
  )
  return order.filter((taskID) => !cancelled.has(taskID))
}

export const settledPlanWorkStates = ["accepted", "incorporated", "cancelled"] as const
export function planWorkSettled(nodes: readonly WorkNode[]): boolean {
  return nodes.every((node) => (settledPlanWorkStates as readonly string[]).includes(node.state))
}

/** Removing a cancelled middle task preserves the prerequisites of its surviving successors. */
export function withoutCancelledDependencies(
  edges: readonly { prerequisite: string; successor: string }[],
  nodes: readonly WorkNode[],
) {
  const cancelled = new Set(nodes.filter((n) => n.state === "cancelled").map((n) => n.task_id))
  const prerequisites = (id: string, seen = new Set<string>()): string[] => {
    if (!cancelled.has(id)) return [id]
    if (seen.has(id)) return []
    const next = new Set([...seen, id])
    return edges
      .filter((e) => e.successor === id)
      .flatMap((e) => prerequisites(e.prerequisite, next))
  }
  const result = new Map<string, { prerequisite: string; successor: string }>()
  for (const edge of edges) {
    for (const prerequisite of prerequisites(edge.prerequisite))
      result.set(`${prerequisite}:${edge.successor}`, { prerequisite, successor: edge.successor })
  }
  return [...result.values()]
}
