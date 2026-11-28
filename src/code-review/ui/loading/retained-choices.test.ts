import { describe, expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { CodeReviewReviewedBaseline } from "../../contract.ts"
import type { ReviewTransport } from "../transport.ts"
import { createRetainedChoices } from "./retained-choices.ts"

const taskA = "11111111-1111-4111-8111-111111111111"
const taskB = "22222222-2222-4222-8222-222222222222"

const transport = {
  history: async (taskID: string) => ({ taskID, revisions: [], nextCursor: null }),
  reviewed: async (taskID: string) => ({ taskID, baselines: [], nextCursor: null }),
} as unknown as ReviewTransport

const baseline = {
  baselineID: "a".repeat(64),
  projectID: "project",
  taskID: taskA,
  comparisonID: "b".repeat(64),
  identity: { taskID: taskA },
  reviewedAt: 1,
} as unknown as CodeReviewReviewedBaseline

describe("retained baseline ownership", () => {
  test("does not add a late review result to the next task's choices", () => {
    const state = createRoot((dispose) => {
      const [taskID, setTaskID] = createSignal(taskA)
      const choices = createRetainedChoices({
        transport: () => transport,
        taskID,
        refresh: () => 0,
      })
      return { taskID, setTaskID, choices, dispose }
    })

    try {
      const ownerTaskID = state.taskID()
      state.setTaskID(taskB)
      state.choices.addBaseline(baseline, ownerTaskID)
      expect(state.choices.baselines()).toEqual([])
    } finally {
      state.dispose()
    }
  })
})
