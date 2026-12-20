import { expect, test } from "bun:test"
import { createRequire } from "node:module"
import { frameSize, writeFrame } from "../src/streams/frame.ts"
import type { Columns } from "../src/streams/frame.ts"
import { modelBenchmarkColumns } from "../src/streams/sources/models-ref.ts"
import { radarFlowRefs } from "../src/streams/sources/radar-flow-ref.ts"
import { radarRefs } from "../src/streams/sources/radar-ref.ts"

const require = createRequire(import.meta.url)

function streamFrame(columns: Columns, rows: Record<string, unknown>[]) {
  const cells = rows.map((row) => Object.keys(columns).map((name) => row[name] ?? null))
  const buffer = new ArrayBuffer(frameSize(columns, cells))
  writeFrame(buffer, 0, columns, { revision: 1, count: rows.length, before: 0, after: 0 }, cells)
  return { seq: 1, data: Buffer.from(buffer).toString("base64") }
}

// Isolated native host stub: the real Rune callback runs after the current event batch.
// Closing a panel before that callback must not resurrect the stream.
test("retiring a native Radar lease fences queued stream changes", async () => {
  const calls: { method: string; input: Record<string, unknown> }[] = []
  const scheduled: (() => unknown)[] = []
  const controller = new AbortController()
  const runtime = globalThis as typeof globalThis & { task?: unknown }
  const original = runtime.task
  runtime.task = {
    signal: controller.signal,
    delay(seconds: number, callback: () => unknown) {
      if (seconds < 1) scheduled.push(callback)
    },
  }
  try {
    let changed: ((event: object) => void) | undefined
    const ctx = {
      services: {
        Server: {
          OnEvent: () => ({
            Connect: (callback: (event: object) => void) => {
              changed = callback
            },
          }),
          async RpcAsync(_namespace: string, method: string, input: Record<string, unknown>) {
            calls.push({ method, input })
            if (input.source === "models.benchmark") {
              const row = [
                1,
                "/fixture",
                2,
                0,
                "point",
                "Model",
                62.5,
                false,
                { price: { blended: 0.5 } },
              ]
              const frame = new ArrayBuffer(frameSize(modelBenchmarkColumns, [row]))
              writeFrame(
                frame,
                0,
                modelBenchmarkColumns,
                { revision: 1, count: 1, before: 0, after: 0 },
                [row],
              )
              return { ok: true, json: { output: { data: Buffer.from(frame).toString("base64") } } }
            }
            return {
              ok: true,
              json: { output: { seq: 1, data: Buffer.alloc(32).toString("base64") } },
            }
          },
        },
      },
    }
    const { createRadarStreamManager } = require("../desktop/rune/radar-streams.js")
    const streams = createRadarStreamManager(ctx)
    let updates = 0
    const request = {
      scope: { server: "local", directory: "/fixture" },
      source: "radar.sessions",
      filter: {},
      window: 40,
    }
    await streams.read(request, () => updates++)
    const stream = calls[0]!.input.stream
    changed?.({ serverId: "different", data: { stream } })
    expect(scheduled).toHaveLength(0)
    changed?.({ serverId: "local", data: { stream } })
    changed?.({ serverId: "local", data: { stream } })
    expect(scheduled).toHaveLength(1)
    streams.closeAll()
    await scheduled[0]!()
    expect(calls.map((call) => call.method)).toEqual(["open", "close"])
    expect(updates).toBe(0)

    const { columns } = require("../desktop/rune/models-sources.js")
    const models = createRadarStreamManager(ctx, { columns })
    const points = await models.read({ ...request, source: "models.benchmark", order: "chart" })
    expect(calls.at(-1)?.input.order).toBe("chart")
    expect(points).toEqual([
      {
        id: 1,
        project_directory: "/fixture",
        view_id: 2,
        ord: 0,
        kind: "point",
        label: "Model",
        score: 62.5,
        observed: false,
        detail: { price: { blended: 0.5 } },
      },
    ])
    models.closeAll()
  } finally {
    controller.abort()
    if (original === undefined) delete runtime.task
    else runtime.task = original
  }
})

test("native Radar retains bounded concurrent worker lanes and prunes departed sessions", async () => {
  const calls: { method: string; input: Record<string, any> }[] = []
  const scheduled: (() => unknown)[] = []
  const streamsByID = new Map<string, { source: string; sessionID?: string }>()
  const controller = new AbortController()
  const runtime = globalThis as typeof globalThis & { task?: unknown }
  const original = runtime.task
  runtime.task = {
    signal: controller.signal,
    delay(seconds: number, callback: () => unknown) {
      if (seconds < 1) scheduled.push(callback)
    },
  }
  try {
    let changed: ((event: object) => void) | undefined
    const ctx = {
      services: {
        Server: {
          OnEvent: () => ({ Connect: (callback: (event: object) => void) => (changed = callback) }),
          async RpcAsync(_namespace: string, method: string, input: Record<string, any>) {
            calls.push({ method, input })
            if (method === "close" || method === "touch") return { ok: true, json: { output: {} } }
            if (method === "open") {
              const stream = String(input.stream)
              streamsByID.set(stream, { source: input.source, sessionID: input.filter?.sessionID })
              const source = input.source as string
              const sessionID = input.filter?.sessionID as string
              const columns =
                source === radarRefs.nativeCalls.name
                  ? radarRefs.nativeCalls.columns
                  : radarFlowRefs.steps.columns
              const row =
                source === radarRefs.nativeCalls.name
                  ? {
                      id: sessionID === "worker-a" ? 1 : 2,
                      project_directory: "/fixture",
                      session_id: sessionID,
                      identity_kind: "native-call",
                      call_id: "call-" + sessionID,
                      detail_call_id: "call-" + sessionID,
                      message_id: "message-" + sessionID,
                      agent: "worker",
                      tool: "edit",
                      attempt_id: "attempt-" + sessionID,
                      status: "running",
                      detail: "src/runner/lifecycle.ts",
                      error: null,
                      first_observed_at: 10,
                      last_observed_at: 11,
                    }
                  : {
                      id: sessionID === "worker-a" ? 11 : 12,
                      project_directory: "/fixture",
                      session_id: sessionID,
                      message_id: "message-" + sessionID,
                      ordinal: 1,
                      provider_id: "openai",
                      model_id: sessionID === "worker-a" ? "gpt-6-sol" : "gpt-6-luna",
                      variant: "high",
                      created_at: 10,
                      streamed_at: 11,
                      completed_at: null,
                      input_tokens: 20,
                      output_tokens: null,
                      error_type: null,
                    }
              return { ok: true, json: { output: streamFrame(columns, [row]) } }
            }
            if (method === "read") {
              const stream = streamsByID.get(String(input.stream))!
              const columns =
                stream.source === radarRefs.nativeCalls.name
                  ? radarRefs.nativeCalls.columns
                  : radarFlowRefs.steps.columns
              return { ok: true, json: { output: streamFrame(columns, []) } }
            }
            return { ok: true, json: { output: streamFrame({ id: "int" }, []) } }
          },
        },
      },
    }
    const { createRadarStreamManager, sources } = require("../desktop/rune/radar-streams.js")
    expect(Object.keys(sources.columns[radarRefs.nativeCalls.name])).toEqual(
      Object.keys(radarRefs.nativeCalls.columns),
    )
    expect(Object.keys(sources.columns[radarFlowRefs.steps.name])).toEqual(
      Object.keys(radarFlowRefs.steps.columns),
    )
    const streams = createRadarStreamManager(ctx)
    const scope = { server: "local", directory: "/fixture" }
    const read = (source: string, sessionID: string) =>
      streams.read({ scope, source, filter: { sessionID }, window: 40 }, () => {})
    const [callsA, callsB, stepsA, stepsB] = await Promise.all([
      read(radarRefs.nativeCalls.name, "worker-a"),
      read(radarRefs.nativeCalls.name, "worker-b"),
      read(radarFlowRefs.steps.name, "worker-a"),
      read(radarFlowRefs.steps.name, "worker-b"),
    ])
    expect(callsA[0]).toMatchObject({ session_id: "worker-a", tool: "edit", status: "running" })
    expect(callsB[0]).toMatchObject({ session_id: "worker-b", tool: "edit" })
    expect(stepsA[0]).toMatchObject({ session_id: "worker-a", model_id: "gpt-6-sol" })
    expect(stepsB[0]).toMatchObject({ session_id: "worker-b", model_id: "gpt-6-luna" })

    const workerBStream = calls.find(
      (call) =>
        call.method === "open" &&
        call.input.source === radarRefs.nativeCalls.name &&
        call.input.filter.sessionID === "worker-b",
    )!.input.stream
    const readsBefore = calls.filter((call) => call.method === "read").length
    changed?.({ serverId: "local", data: { stream: workerBStream } })
    changed?.({ serverId: "local", data: { stream: workerBStream } })
    expect(scheduled).toHaveLength(1)
    await scheduled.shift()!()
    expect(calls.filter((call) => call.method === "read")).toHaveLength(readsBefore + 1)

    streams.closeWhere(
      (request: { source?: string; filter?: { sessionID?: string } }) =>
        request.source === radarRefs.nativeCalls.name && request.filter?.sessionID === "worker-a",
    )
    expect(
      calls.filter((call) => call.method === "close").map((call) => call.input.stream),
    ).toHaveLength(1)
    streams.closeAll()
    expect(calls.filter((call) => call.method === "close")).toHaveLength(4)
  } finally {
    controller.abort()
    if (original === undefined) delete runtime.task
    else runtime.task = original
  }
})

/** What a native reader sends to open a stream; later calls carry only the stream. */
type StreamInput = {
  stream: string
  source: string
  window: number
  order?: string
  filter: { sessionID?: string; exactSession?: boolean; [name: string]: unknown }
}

/** A scripted Rune host for the native stream readers: frames by source, and a manual clock. */
function scriptedHost(
  rowsFor: (input: StreamInput) => Record<string, unknown>[],
  afterFor: (input: StreamInput) => number = () => 0,
) {
  const calls: { method: string; input: StreamInput }[] = []
  const timers: { seconds: number; run: () => unknown }[] = []
  const alive = new Set<string>()
  const lapsed = new Set<string>()
  let changed: ((event: object) => void) | undefined
  const nativeColumns: Record<string, Columns> = require("../desktop/rune/radar-sources.js").columns
  const frame = (input: StreamInput, rows: Record<string, unknown>[]) => {
    const columns = nativeColumns[input.source]!
    const cells = rows.map((row) => Object.keys(columns).map((name) => row[name] ?? null))
    const buffer = new ArrayBuffer(frameSize(columns, cells))
    writeFrame(
      buffer,
      0,
      columns,
      { revision: 1, count: rows.length, before: 0, after: afterFor(input) },
      cells,
    )
    return Buffer.from(buffer).toString("base64")
  }
  const sources = new Map<string, StreamInput>()
  let seq = 0
  const ctx = {
    services: {
      Server: {
        OnEvent: () => ({ Connect: (callback: (event: object) => void) => (changed = callback) }),
        Connected: { Connect() {} },
        async RpcAsync(_namespace: string, method: string, input: StreamInput) {
          calls.push({ method, input })
          if (method === "open" || method === "openOperator") {
            alive.add(input.stream)
            sources.set(input.stream, input)
          }
          if (method === "close") alive.delete(input.stream)
          if (method === "touch")
            return { ok: true, json: { output: { alive: !lapsed.has(input.stream) } } }
          if (method !== "open" && method !== "openOperator" && method !== "read")
            return { ok: true, json: { output: {} } }
          const opened = sources.get(input.stream)!
          return {
            ok: true,
            json: { output: { seq: ++seq, data: frame(opened, rowsFor(opened)) } },
          }
        },
      },
    },
  }
  return {
    ctx,
    calls,
    alive,
    lapsed,
    task: {
      signal: new AbortController().signal,
      delay(seconds: number, run: () => unknown) {
        timers.push({ seconds, run })
      },
      defer(run: () => unknown) {
        timers.push({ seconds: 0, run })
      },
      wait: async () => 0,
    },
    opens: (source: string) =>
      calls.filter(
        (call) =>
          (call.method === "open" || call.method === "openOperator") &&
          call.input.source === source,
      ),
    notify(source: string, sessionID?: string) {
      for (const [stream, input] of sources)
        if (alive.has(stream) && input.source === source && input.filter.sessionID === sessionID)
          changed?.({ serverId: "local", data: { stream } })
    },
    /** Runs the timers waiting exactly `seconds` once: one turn of a repeating timer. */
    async fire(seconds: number) {
      const due = timers.filter((timer) => timer.seconds === seconds)
      for (const timer of due) timers.splice(timers.indexOf(timer), 1)
      for (const timer of due) await timer.run()
    },
    /** Runs the timers due within `seconds`, and those they schedule, until none is left. */
    async settle(seconds = 1) {
      for (let round = 0; round < 50; round++) {
        await new Promise((resolve) => setTimeout(resolve, 0))
        const due = timers.filter((timer) => timer.seconds <= seconds)
        if (due.length === 0) return
        for (const timer of due) timers.splice(timers.indexOf(timer), 1)
        for (const timer of due) await timer.run()
      }
      throw new Error("the native reader did not settle")
    },
  }
}

// The windows are the Monitor's (`src/radar/monitor-streams.ts`): a listed session reads its 18
// newest calls and steps whether or not it has a task, and a worker older than the sessions
// window is read by its own row.
test("native Radar reads the Monitor's windows for every listed session", async () => {
  const now = Date.now()
  const session = (id: number, sessionID: string, role: string) => ({
    id,
    project_directory: "/fixture",
    session_id: sessionID,
    role,
    agent: role === "architect" ? "architect" : "lazers-implementer",
    busy: role !== "architect",
    pending_input: false,
    pending_permissions: 0,
    pending_forms: 0,
    archived: false,
    created_at: now,
    updated_at: now,
    host_updated_at: now,
  })
  const attempt = (id: string, sessionID: string) => ({
    id,
    project_directory: "/fixture",
    session_id: sessionID,
    plan_id: "plan",
    task_id: `task-${id}`,
    number: 1,
    state: "running",
    started_at: now,
    tool_count: 0,
    takeover: false,
    reference: `LZ-${id}`,
    title: id,
  })
  let assignments = [attempt("a", "ses-a"), attempt("out", "ses-out")]
  let burst = false
  const burstRead = (input: StreamInput) =>
    burst && input.source === "radar.steps" && input.filter.sessionID === "ses-a"
  const host = scriptedHost(
    (input) => {
      if (input.source === "radar.sessions")
        return input.filter.exactSession
          ? [session(9, String(input.filter.sessionID), "worker")]
          : [session(1, "ses-arch", "architect"), session(2, "ses-a", "worker")]
      if (input.source === "radar.assignments") return assignments
      if (burstRead(input))
        return [
          {
            id: 1,
            project_directory: "/fixture",
            session_id: "ses-a",
            message_id: "burst-step",
            ordinal: 1,
            provider_id: "openai",
            model_id: "fixture",
            created_at: now,
            activity_at: now,
          },
        ]
      return []
    },
    (input) => (burstRead(input) && input.window === 18 ? 1 : 0),
  )
  const runtime = globalThis as typeof globalThis & { task?: unknown }
  const original = runtime.task
  runtime.task = host.task
  try {
    const { createRadarStreamManager } = require("../desktop/rune/radar-streams.js")
    const { createRadarMonitorData } = require("../desktop/rune/radar-monitor-data.js")
    const streams = createRadarStreamManager(host.ctx)
    const monitor = createRadarMonitorData(
      streams,
      () => require("../desktop/rune/radar-models.js"),
      {
        changed() {},
        online: () => true,
      },
    )
    const scope = { kind: "project", sessionID: "ses-arch" }
    monitor.open({ id: "ses-arch", server: "local", directory: "/fixture" }, "project")
    await host.settle()

    const windowOf = (source: string) => host.opens(source).map((call) => call.input.window)
    expect(windowOf("radar.sessions").toSorted()).toEqual([1, 40])
    expect(windowOf("radar.assignments")).toEqual([40])
    expect(host.opens("radar.scheduler")[0]!.input).toMatchObject({ window: 1, order: "key" })
    expect(host.opens("radar.workload")[0]!.input).toMatchObject({ window: 1, order: "key" })
    expect(
      host.calls
        .filter((call) => call.method === "open")
        .every((call) => JSON.stringify(call.input.filter.scope) === JSON.stringify(scope)),
    ).toBe(true)
    const listed = ["ses-a", "ses-arch", "ses-out"]
    for (const source of ["radar.nativeCalls", "radar.steps"]) {
      expect(
        host
          .opens(source)
          .map((call) => call.input.filter.sessionID)
          .toSorted(),
      ).toEqual(listed)
      expect(new Set(windowOf(source))).toEqual(new Set([18]))
    }
    // Only a session with an active attempt has runner tool rows to read.
    expect(
      host
        .opens("observability.liveHistory")
        .map((call) => call.input.filter)
        .toSorted((a, b) => String(a.sessionID).localeCompare(String(b.sessionID))),
    ).toEqual([
      { scope, sessionID: "ses-a", attemptID: "a", toolsOnly: true },
      { scope, sessionID: "ses-out", attemptID: "out", toolsOnly: true },
    ])
    expect(new Set(windowOf("observability.liveHistory"))).toEqual(new Set([18]))
    // The worker outside the sessions window is read by its own row and is still listed.
    expect(
      host.opens("radar.sessions").find((call) => call.input.window === 1)!.input.filter,
    ).toEqual({
      scope,
      sessionID: "ses-out",
      exactSession: true,
    })
    expect(host.opens("radar.transcripts")[0]!.input).toMatchObject({
      filter: { scope, sessionIDs: listed },
      window: 3,
      order: "key",
    })
    expect(
      monitor
        .data()
        .live.sessions.map((row: { sessionID: string }) => row.sessionID)
        .toSorted(),
    ).toEqual(listed)

    // A finished attempt releases exactly its session's leases; the rest keep their streams.
    const before = host.calls.length
    assignments = [attempt("a", "ses-a")]
    host.notify("radar.assignments")
    await host.settle()
    const after = host.calls.slice(before)
    const closed = after.filter((call) => call.method === "close").length
    expect(closed).toBe(5) // its calls, steps, tool rows and own session row, and the old transcripts read
    expect(after.filter((call) => call.method === "open").map((call) => call.input.source)).toEqual(
      ["radar.transcripts"],
    )
    expect(
      monitor
        .data()
        .live.sessions.map((row: { sessionID: string }) => row.sessionID)
        .toSorted(),
    ).toEqual(["ses-a", "ses-arch"])

    // A lease the service let lapse is opened again, not kept as a dead stream.
    const sessions = host.opens("radar.sessions").find((call) => call.input.window === 40)!
    host.lapsed.add(sessions.input.stream)
    host.alive.delete(sessions.input.stream)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const realNow = Date.now
    Date.now = () => realNow() + 21_000
    try {
      await host.fire(20)
      await host.settle()
    } finally {
      Date.now = realNow
    }
    const reopened = host.opens("radar.sessions").filter((call) => call.input.window === 40)
    expect(reopened).toHaveLength(2)
    expect(reopened[1]!.input.stream).not.toBe(sessions.input.stream)

    monitor.close()
    await host.settle()
    expect(host.alive.size).toBe(0)

    // A scope reopened while an assembly of its earlier frames is still pending assembles its
    // own: the earlier scope's pending assembly must not stand in for it.
    const landed = () => new Promise((resolve) => setTimeout(resolve, 0))
    const target = { id: "ses-arch", server: "local", directory: "/fixture" }
    monitor.open(target, "project")
    await landed()
    monitor.close()
    monitor.open(target, "project")
    await landed()
    await host.settle()
    expect(
      monitor
        .data()
        .live?.sessions.map((row: { sessionID: string }) => row.sessionID)
        .toSorted(),
    ).toEqual(["ses-a", "ses-arch"])
    monitor.close()

    // Global Radar must send the qualified owner/session tuples expected by radar.transcripts.
    // Bare directory strings cause the live operator activity stream to fail validation.
    burst = true
    monitor.open({ ...target, id: "" }, "all", { kind: "all" })
    await host.settle()
    expect(host.opens("radar.transcripts").at(-1)!.input.filter).toEqual({
      sessionIDs: ["ses-a", "ses-arch"],
      owners: [
        ["/fixture", "ses-a"],
        ["/fixture", "ses-arch"],
      ],
    })
    expect(
      host
        .opens("radar.steps")
        .filter((call) => call.method === "openOperator" && call.input.filter.sessionID === "ses-a")
        .map((call) => call.input.window),
    ).toEqual([18, 36])
    expect(host.opens("radar.history").at(-1)!.input).toMatchObject({
      filter: { sessionID: "ses-a", ownerDirectory: "/fixture", attemptID: "a", toolsOnly: true },
      order: "activity",
    })
    monitor.close()
    streams.dispose()
  } finally {
    if (original === undefined) delete runtime.task
    else runtime.task = original
  }
})
