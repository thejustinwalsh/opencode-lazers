import { expect, test } from "bun:test"
import { getShortestPaths } from "xstate/graph"
import {
  planMachine,
  planWorkDecision as evaluate,
  reconcilePlanWork,
  remainingIntegrationOrder,
  type PlanWorkFacts,
} from "./plan-machine.ts"

const planWorkDecision = (work: PlanWorkFacts) => evaluate(work, "running")

const facts = (overrides: Partial<PlanWorkFacts> = {}): PlanWorkFacts => ({
  nodes: [
    { task_id: "cancelled", state: "cancelled", reason: "cancelled" },
    { task_id: "next", state: "queued", reason: null },
  ],
  selected: 0,
  outstanding: 0,
  reservations: 0,
  paused: false,
  ...overrides,
})

test("plan machine chooses dispatch, active work and reservation release before a sibling failure", () => {
  const nodes: PlanWorkFacts["nodes"] = [{ task_id: "failed", state: "failed", reason: "exit 7" }]
  expect(planWorkDecision(facts({ nodes, selected: 1 }))).toEqual({ kind: "dispatch" })
  expect(planWorkDecision(facts({ nodes, outstanding: 1 }))).toEqual({ kind: "active" })
  expect(planWorkDecision(facts({ nodes, reservations: 1 }))).toEqual({ kind: "reservations" })
  expect(planWorkDecision(facts({ nodes }))).toEqual({
    kind: "blocked",
    taskID: "failed",
    reason: "exit 7",
  })
})

test("cancelled work settles without claiming that it was implemented", () => {
  const nodes: PlanWorkFacts["nodes"] = [
    { task_id: "cancelled", state: "cancelled", reason: null },
    { task_id: "done", state: "accepted", reason: null },
  ]
  expect(planWorkDecision(facts({ nodes }))).toEqual({ kind: "finish" })
  expect(remainingIntegrationOrder(["cancelled", "done"], nodes)).toEqual(["done"])
  expect(planWorkDecision(facts({ nodes: nodes.slice(0, 1) }))).toEqual({ kind: "cancel" })
})

test("waiting always names dispatch unpause or the existing Architect queue review", () => {
  expect(planWorkDecision(facts())).toEqual({ kind: "wait", wake: "queue-review" })
  expect(planWorkDecision(facts({ paused: true, selected: 1, reservations: 1 }))).toEqual({
    kind: "wait",
    wake: "dispatch-unpaused",
  })
  expect(planWorkDecision(facts({ paused: true, outstanding: 1 }))).toEqual({ kind: "active" })
})

test("reconciliation clears only the current cancelled-task hold, never an unrelated decision", () => {
  expect(reconcilePlanWork("blocked", facts({ reason: "Task cancelled: cancelled" }))).toBe(
    "running",
  )
  expect(
    reconcilePlanWork("blocked", facts({ reason: "Task cancelled: earlier failed check" })),
  ).toBe("running")
  for (const reason of [
    "Combined artifact verification failed",
    "Scope divergence needs a decision",
    "User pause",
  ])
    expect(reconcilePlanWork("blocked", facts({ reason }))).toBe("blocked")
  expect(reconcilePlanWork("cancelling", facts({ reason: "Task cancelled: cancelled" }))).toBe(
    "cancelling",
  )
})

test("generated plan-machine paths exercise every work decision with observed facts", () => {
  const cancelled = { task_id: "cancelled", state: "cancelled", reason: null } as const
  const events = [
    facts({ selected: 1 }),
    facts({ outstanding: 1 }),
    facts({ reservations: 1 }),
    facts({ nodes: [{ task_id: "failed", state: "failed", reason: "exit 7" }] }),
    facts({ nodes: [cancelled, { task_id: "done", state: "accepted", reason: null }] }),
    facts({ nodes: [cancelled] }),
    facts(),
    facts({ paused: true }),
  ].map((work) => ({ type: "EVALUATE_WORK", work }))
  const paths = getShortestPaths(planMachine, {
    fromState: planMachine.resolveState({ value: "running", context: {} }),
    events,
  })
  const decisions = paths.flatMap((path) => {
    const d = path.state.context.decision
    return d ? [d.kind === "wait" ? `${d.kind}:${d.wake}` : d.kind] : []
  })
  expect([...new Set(decisions)].sort()).toEqual([
    "active",
    "blocked",
    "cancel",
    "dispatch",
    "finish",
    "reservations",
    "wait:dispatch-unpaused",
    "wait:queue-review",
  ])
})
