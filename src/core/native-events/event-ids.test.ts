import { expect, test } from "bun:test"
import { createBoundedEventIds, EVENT_ID_ENTRY_BYTES } from "./event-ids.ts"

test("a new id is recorded, a repeat is a duplicate", () => {
  const ids = createBoundedEventIds()
  expect(ids.add("evt_1")).toBe(true)
  expect(ids.has("evt_1")).toBe(true)
  expect(ids.add("evt_1")).toBe(false)
  expect(ids.size).toBe(1)
  expect(ids.bytes).toBe(EVENT_ID_ENTRY_BYTES)
})

test("the set is bounded and evicts oldest first", () => {
  const ids = createBoundedEventIds(EVENT_ID_ENTRY_BYTES * 3)
  for (let index = 0; index < 10; index++) ids.add(`evt_${index}`)
  expect(ids.size).toBeLessThanOrEqual(3)
  expect(ids.bytes).toBeLessThanOrEqual(EVENT_ID_ENTRY_BYTES * 3)
  expect(ids.has("evt_0")).toBe(false)
  expect(ids.has("evt_9")).toBe(true)
  // An evicted id that comes back is processed again, never refused.
  expect(ids.add("evt_0")).toBe(true)
})
