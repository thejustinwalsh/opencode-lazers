import { expect, test } from "bun:test"
import { outcomeTaskIDs } from "./outcome-streams.ts"

test("one outcome task identity contract filters malformed fields and deduplicates all carriers", () => {
  expect(
    outcomeTaskIDs({
      payload: JSON.stringify({
        taskID: "a",
        taskIDs: ["a", 3, "b"],
        reviewableTasks: [null, false, { taskID: 5 }, { taskID: "c" }, { taskID: "b" }],
      }),
    }),
  ).toEqual(["a", "b", "c"])
  for (const payload of ["{", "null", "[]"]) expect(outcomeTaskIDs({ payload })).toEqual([])
})
