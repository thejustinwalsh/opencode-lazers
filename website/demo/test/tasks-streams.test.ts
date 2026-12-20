import { nativeRead } from "../src/panels/tasks-answers.ts"
import hero from "../stories/hero.ts"
import { expect, test } from "bun:test"
import { readFrame } from "../../../src/streams/frame.ts"
import {
  taskBucketCountColumns,
  taskScheduleColumns,
} from "../../../src/streams/sources/tasks-ref.ts"
import { taskStreams } from "../src/panels/tasks-streams.ts"
import type { DemoTask } from "../src/panels/tasks-answers.ts"

const plan = "Plan"
const tasks: DemoTask[] = Array.from({ length: 12 }, (_, index) => ({
  n: 100 + index,
  title: `Task ${index}`,
  state: index < 2 ? "running" : index < 9 ? "queued" : "accepted",
  plan,
}))
const decode = <C extends Record<string, "text" | "int" | "bool" | "json">>(
  reply: { data: string },
  columns: C,
) => {
  const bytes = Uint8Array.from(atob(reply.data), (c) => c.charCodeAt(0))
  return readFrame(bytes.buffer, 0, columns)
}
const open = (server: ReturnType<typeof taskStreams>, window: number, anchor?: never) =>
  server.open({
    stream: "s",
    source: "tasks.schedule",
    filter: { state: "all" },
    order: "schedule",
    window,
    ...(anchor ? { anchor } : {}),
  })

test("the demo's tasks.schedule stream windows, slides and seeks over the mock rows", () => {
  const server = taskStreams(() => ({ tasks }), "/demo")
  let frame = decode(open(server, 5), taskScheduleColumns)
  expect(frame.header).toMatchObject({ count: 5, before: 0, after: 7 })
  expect(frame.row(0).reference).toBe("LZ-100")
  frame = decode(server.slide({ stream: "s", delta: 4 }), taskScheduleColumns)
  expect(frame.header).toMatchObject({ count: 5, before: 4, after: 3 })
  expect(frame.row(0).reference).toBe("LZ-104")
  frame = decode(server.slide({ stream: "s", delta: 100 }), taskScheduleColumns)
  expect(frame.header).toMatchObject({ before: 7, after: 0 })
  frame = decode(
    server.seek({
      stream: "s",
      anchor: { key: ["00000001-0000-4000-8000-000000000066"], place: "start" },
    }),
    taskScheduleColumns,
  )
  expect(frame.row(0).reference).toBe("LZ-102")
})

test("the demo answers chip counters and the index as ready", () => {
  const server = taskStreams(() => ({ tasks }), "/demo")
  const counts = decode(
    server.open({
      stream: "c",
      source: "tasks.bucketCounts",
      filter: {},
      order: "bucket",
      window: 20,
    }),
    taskBucketCountColumns,
  )
  const byBucket = new Map(
    Array.from({ length: counts.header.count }, (_, i) => [counts.row(i).bucket, counts.row(i).n]),
  )
  expect(byBucket.get("running")).toBe(2)
  expect(byBucket.get("queued")).toBe(7)
  expect(byBucket.get("accepted")).toBe(3)
  const index = decode(
    server.open({ stream: "i", source: "tasks.index", filter: {}, order: "project", window: 1 }),
    { project_directory: "text", ready: "bool" },
  )
  expect(index.row(0).ready).toBe(true)
})

test("a story step tells every open Tasks stream to re-read, so the list moves live", async () => {
  const { rpc, tasksChanged } = await import("../src/panels/tasks-answers.ts")
  const { Streams } = await import("../../../src/streams/contract.ts")
  let data = { tasks }
  const server = rpc(() => data)[Streams.id] as unknown as ReturnType<typeof taskStreams>
  open(server, 5)
  data = { tasks: tasks.map((task) => ({ ...task, state: "accepted" as const })) }
  const events: { type: string; data: unknown }[] = []
  tasksChanged((type, payload) => events.push({ type, data: payload }))
  expect(events).toEqual([
    { type: `rpc.${Streams.id}.changed`, data: { stream: "s", seq: expect.any(Number) } },
    // The detail and the rows' current activity follow the tasks change feed.
    {
      type: "rpc.lazers.tasks.changed",
      data: expect.objectContaining({ version: expect.any(Number) }),
    },
  ])
})

test("the demo answers a task's dependencies with the child's own list row", async () => {
  const { taskDependencyRowColumns } = await import("../../../src/streams/sources/tasks-ref.ts")
  const chained: DemoTask[] = [
    { n: 1, title: "First", state: "running", plan },
    { n: 2, title: "Second", state: "queued", plan, after: [1] },
  ]
  const server = taskStreams(() => ({ tasks: chained }), "/demo")
  const open = (filter: Record<string, unknown>) =>
    decode(
      server.open({ stream: "d", source: "tasks.dependencies", filter, order: "ord", window: 10 }),
      taskDependencyRowColumns,
    )
  const second = "00000001-0000-4000-8000-000000000002"
  const first = "00000001-0000-4000-8000-000000000001"
  const prerequisites = open({ parent: second })
  expect(prerequisites.header.count).toBe(1)
  expect(prerequisites.row(0)).toMatchObject({
    child_reference: "LZ-1",
    child_state: "running",
    waiting: true,
    c_status: "running",
    parent_reference: "LZ-2",
  })
  expect(open({ task: first }).row(0).parent_reference).toBe("LZ-2")
  expect(open({ parent: first }).header.count).toBe(0)
})

test("native Tasks reads switch from open to all and respect search without enabling writes", () => {
  const data = {
    tasks: hero.initial.tasks.map((task, i) =>
      i ? task : { ...task, state: "accepted" as const },
    ),
  }
  expect(nativeRead(data, "nativeList", {})).toMatchObject({ count: 3, stateLabel: "Open" })
  expect(nativeRead(data, "nativeList", { states: [] })).toMatchObject({
    count: 4,
    stateLabel: "All",
  })
  expect(nativeRead(data, "nativeList", { states: [], search: "conflict" })).toMatchObject({
    count: 1,
    items: [{ reference: "LZ-204" }],
  })
  expect(nativeRead(data, "start", {})).toBeUndefined()
})
