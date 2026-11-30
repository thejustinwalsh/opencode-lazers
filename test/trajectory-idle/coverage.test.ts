import { expect, test } from "bun:test"
import { coveredIdle, idleStreamsReady } from "../../src/trajectory-panel/idle-coverage.ts"
import { buildAxis } from "../../src/trajectory-panel/axis.ts"
import { eventFromRow } from "../../src/trajectory-panel/rows.ts"
import {
  ORIGIN,
  MINUTE,
  fromMessages,
  idleMessages,
  message,
  panelData,
  timeline,
} from "./fixture.ts"

test("sparse model, tool and check endpoints are activity, never idle proof", () => {
  const data = panelData([
    eventFromRow(
      {
        ref: "step:s",
        kind: "assistant-step",
        message_id: "m",
        at: ORIGIN,
        completed_at: ORIGIN + 10 * MINUTE,
      },
      "t",
    ),
    eventFromRow(
      {
        ref: "call:c",
        kind: "tool",
        message_id: "m",
        call_id: "c",
        at: ORIGIN,
        completed_at: ORIGIN + 10 * MINUTE,
      },
      "t",
    ),
  ])
  data.recorded.checks = [
    {
      id: "lint",
      checkID: "lint",
      taskID: "t",
      attemptID: "a",
      scope: "attempt",
      state: "completed",
      startedAt: ORIGIN,
      endedAt: ORIGIN + 10 * MINUTE,
      exitCode: 0,
      timingBasis: "receipt",
    },
  ]
  expect(data.events[0]!.completedAt).toBe(ORIGIN + 10 * MINUTE)
  expect(timeline(data).breaks).toEqual([])
  expect(timeline(data).durationMs).toBe(10 * MINUTE)
})

test("positive native adjacent-message proof compresses; timestamps and durations stay real", () => {
  const data = panelData(fromMessages(idleMessages()))
  const line = timeline(data)
  expect(line.breaks).toHaveLength(1)
  expect(line.breaks![0]!.label).toBe("8m30s idle")
  expect(line.breaks![0]!.width).toBeLessThan(20)
  expect(data.events[0]!.at).toBe(ORIGIN + 30_000)
  expect(line.durationMs).toBe(10 * MINUTE)
  expect(line.origin).toBe(ORIGIN)
})

test("native page edges, missing and reversed next times do not fabricate coverage", () => {
  const idle = idleMessages()[0]!
  for (const messages of [
    [idle],
    [idle, message("reverse", "user", 0, { text: "x" })],
    [idle, { ...message("missing", "user", 0), time: {} } as never],
  ])
    expect(timeline(panelData(fromMessages(messages))).breaks).toEqual([])
  // A message that projects no visible event still bounds proof; never skip ahead to a later user.
  const events = fromMessages([idle, message("hidden", "system", MINUTE), idleMessages()[1]!])
  expect(events[0]!.idleCoverage!.endAt).toBe(ORIGIN + MINUTE)
  expect(timeline(panelData(events)).breaks).toEqual([])
})

test("unloaded, failed or reconnecting stored tracks are unknown even with native idle", () => {
  const complete = { fresh: () => true, before: () => 0, after: () => 0, error: () => undefined }
  expect(idleStreamsReady([complete, complete, complete, complete])).toBe(true)
  for (const stream of [
    undefined,
    { ...complete, fresh: () => false },
    { ...complete, before: () => "more" as const },
    { ...complete, after: () => 1 },
    { ...complete, error: () => new Error("reconnect") },
  ])
    expect(idleStreamsReady([complete, complete, complete, stream])).toBe(false)
  const data = panelData(fromMessages(idleMessages()))
  data.idleCoverageReady = false
  expect(timeline(data).breaks).toEqual([])
  data.idleCoverageReady = true
  expect(timeline(data).breaks).toHaveLength(1)
})

test("overlapping tool/model work and checks veto session idle across tracks", () => {
  const proof = fromMessages(idleMessages())
  for (const kind of ["tool", "worker-tool", "assistant-step", "shell", "worker-shell"]) {
    const data = panelData([
      ...proof,
      {
        id: "active",
        kind,
        at: ORIGIN,
        completedAt: ORIGIN + 10 * MINUTE,
      },
    ])
    expect(timeline(data).breaks).toEqual([])
    delete data.events.at(-1)!.completedAt
    expect(timeline(data).breaks).toEqual([])
  }
  const data = panelData(proof)
  const check = {
    id: "check",
    checkID: "check",
    taskID: "t",
    attemptID: null,
    scope: "plan" as const,
    state: "completed",
    startedAt: ORIGIN + 3 * MINUTE,
    endedAt: ORIGIN + 7 * MINUTE,
    exitCode: 0,
    timingBasis: "receipt",
  }
  data.recorded.checks = [check]
  expect(coveredIdle(data)).toEqual([
    { startMs: ORIGIN + 30_000, endMs: check.startedAt },
    { startMs: check.endedAt, endMs: ORIGIN + 9 * MINUTE },
  ])
  for (const [start, end] of [
    [null, null],
    [ORIGIN, null],
    [ORIGIN + 9 * MINUTE, ORIGIN],
  ]) {
    data.recorded.checks = [{ ...check, startedAt: start!, endedAt: end! }]
    expect(timeline(data).breaks).toEqual([])
  }
})

test("recording gaps, compaction and undatable runner effects remain unknown", () => {
  for (const kind of ["worker-gap", "compaction", "runner-effect"]) {
    const data = panelData([...fromMessages(idleMessages()), { id: kind, kind, at: ORIGIN }])
    expect(timeline(data).breaks).toEqual([])
  }
  const data = panelData(fromMessages(idleMessages()))
  data.recorded.attempts.push({ ...data.recorded.attempts[0]!, id: "other", startedAt: ORIGIN })
  expect(timeline(data).breaks).toEqual([])
})

test("a stored shell fact is not a point of activity when its process interval is unavailable", () => {
  const shell = eventFromRow(
    { ref: "pr:shell", kind: "progress", event: "worker-shell", at: ORIGIN + 8 * MINUTE },
    "t",
  )
  expect(shell.kind).toBe("worker-shell")
  expect(timeline(panelData([...fromMessages(idleMessages()), shell])).breaks).toEqual([])
})

test("retained shell creation is not proof that the process had not started earlier", () => {
  const [idle] = idleMessages()
  const shell = message("shell", "shell", 9 * MINUTE, {
    time: { created: ORIGIN + 9 * MINUTE, completed: ORIGIN + 10 * MINUTE },
    status: "completed",
  })
  const events = fromMessages([idle!, shell])
  expect(events[1]?.completedAt).toBe(ORIGIN + 10 * MINUTE)
  expect(timeline(panelData(events)).breaks).toEqual([])
})

test("points split idle; overlapping and out-of-range explicit spans stay bounded", () => {
  const data = panelData([
    ...fromMessages(idleMessages()),
    { id: "point", kind: "user", at: ORIGIN + 5 * MINUTE },
  ])
  expect(timeline(data).breaks).toHaveLength(2)
  const axis = buildAxis(10 * MINUTE, [
    { startMs: -MINUTE, endMs: 2 * MINUTE },
    { startMs: MINUTE, endMs: 3 * MINUTE },
    { startMs: 9 * MINUTE, endMs: 20 * MINUTE },
    { startMs: NaN, endMs: Infinity },
    { startMs: 5 * MINUTE, endMs: 4 * MINUTE },
  ])
  expect(axis.idle).toEqual([
    { startMs: 0, endMs: 3 * MINUTE },
    { startMs: 9 * MINUTE, endMs: 10 * MINUTE },
  ])
})
