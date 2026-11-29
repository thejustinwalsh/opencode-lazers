import { afterAll, beforeAll, expect, test } from "bun:test"
import { createStreamsService } from "../../src/streams/rpc.ts"
import { itemSource } from "../../src/streams/test-source.ts"
import { seedItems, testPool, type SeededDatabase } from "../../src/streams/test-harness.ts"
import type { ReaderPool } from "../../src/streams/pool.ts"
import { anchoredScrollTop, spliceItems, viewportAnchor } from "../../src/tasks/virtual-rows.ts"
import type { ExecutionListRow } from "../../src/tasks/task-row.ts"

let seeded: SeededDatabase
let pool: ReaderPool

beforeAll(() => {
  seeded = seedItems(500)
  pool = testPool(seeded.path)
})

afterAll(async () => {
  await pool.close()
  seeded.close()
})

test("RPC frames carry a current resume anchor without losing intentional tail following", async () => {
  const service = createStreamsService({ pool, changed: () => {} })
  const id = `tail-${crypto.randomUUID()}`
  try {
    const tail = await service.open({
      stream: id,
      source: itemSource.name,
      filter: {},
      order: "id",
      window: 60,
      anchor: "tail",
    })
    expect(tail.anchor).toBe("tail")
    expect((await service.slide({ stream: id, delta: -25 })).anchor).toEqual({
      key: [416],
      place: "start",
    })
    expect((await service.read({ stream: id })).anchor).toEqual({
      key: [416],
      place: "start",
    })
  } finally {
    service.close({ stream: id })
  }
})

const task = (taskID: string, dependencies: readonly string[] = []): ExecutionListRow => ({
  taskID,
  title: taskID,
  status: "queued",
  reason: null,
  waiting: false,
  holdReason: null,
  ordinal: 0,
  dependencyCount: dependencies.length,
  dependencyTasks: dependencies.map((id) => ({
    taskID: id,
    reference: id,
    title: id,
    state: "queued",
    waiting: false,
  })),
  contextOnly: false,
  prerequisites: [],
  successors: [],
})

const flattened = (rows: readonly ExecutionListRow[], expanded: readonly string[] = []) =>
  spliceItems({
    rows: rows.map((row) => ({ row })),
    expanded: new Set(expanded),
    children: (_key, parent) =>
      rows
        .find((row) => row.taskID === parent)
        ?.dependencyTasks?.map(({ taskID }) => task(taskID)) ?? [],
  })

const starts = (keys: readonly string[]) => new Map(keys.map((key, index) => [key, index * 32]))

const restoreAnchor = (
  key: string,
  scrollTop: number,
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
) => {
  const anchor = viewportAnchor(scrollTop, 0, {
    key,
    start: before.get(key)!,
  })
  return anchoredScrollTop(anchor, (candidate) => after.get(candidate), scrollTop) ?? scrollTop
}

test("Tasks keeps the keyed pixel anchor through rapid windows, expansion, and live insert/remove", () => {
  const rows = [
    task("parent", ["dependency-a", "dependency-b"]),
    task("dependency-a"),
    task("dependency-b"),
    ...Array.from({ length: 24 }, (_, index) => task(`task-${index}`)),
  ]
  const key = "task:task-8"
  const all = flattened(rows)
  const allKeys = all.map((item) => item.key)
  const fullStarts = starts(allKeys)
  let scrollTop = fullStarts.get(key)! + 11

  for (const offset of [4, 10, 5, 11, 6, 4, 0]) {
    const windowKeys = allKeys.slice(offset, offset + 16)
    expect(new Set(windowKeys).size).toBe(windowKeys.length)
    const windowStarts = starts(windowKeys)
    scrollTop = restoreAnchor(key, scrollTop, fullStarts, windowStarts)
    expect(windowStarts.get(key)! - scrollTop).toBe(-11)
    scrollTop = restoreAnchor(key, scrollTop, windowStarts, fullStarts)
    expect(fullStarts.get(key)! - scrollTop).toBe(-11)
  }

  const expanded = flattened(rows, ["task:parent"])
  const expandedKeys = expanded.map((item) => item.key)
  const expandedStarts = starts(expandedKeys)
  expect(expandedKeys.indexOf(key)).toBe(allKeys.indexOf(key) + 2)
  scrollTop = restoreAnchor(key, scrollTop, fullStarts, expandedStarts)
  expect(expandedStarts.get(key)! - scrollTop).toBe(-11)

  const inserted = flattened([task("live-insert"), ...rows], ["task:parent"])
  const insertedStarts = starts(inserted.map((item) => item.key))
  scrollTop = restoreAnchor(key, scrollTop, expandedStarts, insertedStarts)
  expect(insertedStarts.get(key)! - scrollTop).toBe(-11)

  const removed = flattened(rows, ["task:parent"])
  const removedStarts = starts(removed.map((item) => item.key))
  scrollTop = restoreAnchor(key, scrollTop, insertedStarts, removedStarts)
  expect(removedStarts.get(key)! - scrollTop).toBe(-11)
  expect(removed.map((item) => item.key)).toEqual(expandedKeys)
})
