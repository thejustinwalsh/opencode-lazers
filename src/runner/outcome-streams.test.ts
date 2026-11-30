import { expect, test } from "bun:test"
import { outcomeStream, outcomeTaskIDs, partitionOutcomeRows } from "./outcome-streams.ts"
import type { OutboxRow } from "./store.ts"

function row(id: string, payload: unknown, sequence = 0): OutboxRow {
  return {
    id,
    payload: JSON.stringify(payload),
    sequence,
    plan_id: "plan",
    session_id: "owner",
    message_id: `msg-${id}`,
    state: "pending",
    resume: 1,
    metadata: null,
    receipt: null,
    receipt_count: 0,
    receipt_last_kind: null,
    version: 1,
  }
}

test("one outcome task identity contract filters malformed fields and deduplicates all carriers", () => {
  expect(
    outcomeTaskIDs(
      row("mixed", {
        taskID: "a",
        taskIDs: ["a", 3, "b"],
        reviewableTasks: [null, false, { taskID: 5 }, { taskID: "c" }, { taskID: "b" }],
      }),
    ),
  ).toEqual(["a", "b", "c"])
  for (const payload of ["{", "null", "[]"]) expect(outcomeTaskIDs({ payload })).toEqual([])
})

test("partitioning joins transitive dependencies and multi-task notices without merging plan-wide rows", () => {
  const plan = {
    body: JSON.stringify({
      dependencies: [
        { prerequisite: "a", successor: "b" },
        null,
        { prerequisite: "b", successor: "c" },
      ],
    }),
  }
  const rows = [
    row("c", { taskID: "c" }),
    row("joined", { taskIDs: ["a", "d"] }),
    row("d", { reviewableTasks: [{ taskID: "d" }] }),
    row("independent", { taskID: "e" }),
    row("plan", {}),
  ]
  expect(partitionOutcomeRows(plan, rows).map((group) => group.map((entry) => entry.id))).toEqual([
    ["c", "joined", "d"],
    ["independent"],
    ["plan"],
  ])
  expect(outcomeStream(plan, [rows[0]!, row("newest", { taskID: "b" }, 9)])).toEqual({
    taskIDs: ["c", "b"],
    dependentTaskIDs: ["a", "b"],
    deliveryID: "newest",
  })
})

test("unreadable plan graphs preserve direct affinity and the plan-only stream stays unscoped", () => {
  const plan = { body: "{" }
  const rows = [row("a", { taskID: "a" }), row("b", { taskID: "b" })]
  expect(partitionOutcomeRows(plan, rows)).toEqual([[rows[0]!], [rows[1]!]])
  expect(outcomeStream(plan, rows)?.dependentTaskIDs).toEqual([])
  expect(outcomeStream(plan, [row("plan", {})])).toBeUndefined()
})
