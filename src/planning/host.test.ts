import { expect, test } from "bun:test"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { DateTime, Effect } from "effect"
import { planningHost, planningModel, type PlanningNative } from "./host.ts"

type Call = { method: string; input: Record<string, unknown> }

function stub(overrides: Record<string, (input: never) => unknown> = {}, native?: PlanningNative) {
  const calls: Call[] = []
  const wrap =
    (method: string, fallback: (input: never) => unknown) => (input: Record<string, unknown>) => {
      calls.push({ method, input })
      return Effect.suspend(() => {
        try {
          return Effect.succeed(fallback(input as never))
        } catch (error) {
          return Effect.fail(error)
        }
      })
    }
  const session = {
    create: wrap("create", overrides.create ?? (() => undefined)),
    get: wrap("get", overrides.get ?? (() => ({ time: { updated: DateTime.makeUnsafe(5) } }))),
    prompt: wrap("prompt", overrides.prompt ?? (() => undefined)),
    interrupt: wrap("interrupt", overrides.interrupt ?? (() => undefined)),
    move: wrap("move", overrides.move ?? (() => undefined)),
  }
  // The host's message list over the same array `context` serves, newest page first on request.
  const listCalls: Array<{ order?: string; limit?: number; cursor?: string }> = []
  const messages = {
    message: {
      list: async (input: { order?: string; limit?: number; cursor?: string }) => {
        listCalls.push({ order: input.order, limit: input.limit, cursor: input.cursor })
        const all = (overrides.context ?? (() => []))(input as never) as unknown[]
        const limit = input.limit ?? 50
        const ordered = input.order === "desc" || input.cursor ? [...all].reverse() : all
        const start = input.cursor ? Number(input.cursor) : 0
        const next = start + limit < ordered.length ? String(start + limit) : undefined
        return {
          data: ordered.slice(start, start + limit),
          cursor: { ...(next ? { next } : {}) },
        }
      },
    },
  }
  return { calls, listCalls, host: planningHost({ session } as never, messages as never, native) }
}

const SID = Session.ID.create()
const PARENT = Session.ID.create()
const CHILD = Session.ID.create()
const MID = SessionMessage.ID.create()
const notFound = { _tag: "SessionNotFoundError" }
const at = (ms: number) => DateTime.makeUnsafe(ms)

test("create passes the exact id, parent, agent, route and title", async () => {
  const { host, calls } = stub()
  const result = await host.create({
    id: CHILD,
    parentID: PARENT,
    agent: "lazers-planning-grounding",
    model: { providerID: "openrouter", id: "m", variant: "high" },
    directory: "/repo",
    title: "Planning: grounding",
  })
  expect(result).toBe("created")
  expect(calls[0]!.input).toMatchObject({
    id: CHILD,
    parentID: PARENT,
    agent: "lazers-planning-grounding",
    model: { providerID: "openrouter", id: "m", variant: "high" },
    location: { directory: "/repo" },
    title: "Planning: grounding",
    metadata: { lazersPlanningRun: CHILD },
  })
})

test("create without a model leaves the agent's registered route in force", async () => {
  const { host, calls } = stub()
  await host.create({ id: CHILD, parentID: PARENT, agent: "x", directory: "/r", title: "t" })
  expect("model" in calls[0]!.input).toBe(false)
})

test("a create that fails because the session exists returns exists", async () => {
  const { host } = stub({
    create: () => {
      throw new Error("duplicate")
    },
  })
  expect(
    await host.create({ id: CHILD, parentID: PARENT, agent: "x", directory: "/r", title: "t" }),
  ).toBe("exists")
})

test("a create that fails with no such session surfaces the error", async () => {
  const { host } = stub({
    create: () => {
      throw new Error("boom")
    },
    get: () => {
      throw notFound
    },
  })
  await expect(
    host.create({ id: CHILD, parentID: PARENT, agent: "x", directory: "/r", title: "t" }),
  ).rejects.toThrow("boom")
})

test("prompt sends the message id and text to the session", async () => {
  const { host, calls } = stub()
  await host.prompt({ sessionID: SID, messageID: MID, text: "go", directory: "/r" })
  expect(calls[0]).toEqual({ method: "prompt", input: { sessionID: SID, id: MID, text: "go" } })
})

test("observe on a missing session is not found", async () => {
  const { host } = stub({
    get: () => {
      throw notFound
    },
  })
  expect(await host.observe(SID)).toEqual({ found: false })
})

test("observe reads updated, busy, idle and the last outcome", async () => {
  const { host } = stub({
    get: () => ({
      time: { updated: at(30), busy: at(10), idle: at(20) },
      outcome: "succeeded",
    }),
  })
  expect(await host.observe(SID)).toEqual({
    found: true,
    updatedAt: 30,
    busyAt: 10,
    idleAt: 20,
    outcome: "succeeded",
  })
  const fresh = stub()
  expect(await fresh.host.observe(SID)).toEqual({ found: true, updatedAt: 5 })
})

test("a superseded planning input remains identifiable beyond a page of session history", async () => {
  const latest = SessionMessage.ID.create()
  const history = [
    ...Array(205).fill({ type: "assistant" }),
    { type: "user", id: MID },
    ...Array(205).fill({ type: "assistant" }),
    { type: "user", id: latest },
  ]
  const client = {
    experimental: { job: { list: async () => [] } },
    session: { inbox: { list: async () => [] } },
    message: {
      list: async ({ type }: { type: string }) => ({
        data: type === "user" ? [{ type, id: latest }] : [],
        cursor: {},
      }),
    },
  }
  const { host } = stub(
    { context: () => history },
    {
      connected: (operation) => operation(client as never),
    },
  )
  expect(await host.observe(SID, MID)).toMatchObject({ inputState: "superseded" })
  expect(await host.observe(SID, SessionMessage.ID.create())).toMatchObject({
    inputState: "missing",
  })
})

const assistant = (text: string | null, finish: string, input: number, output: number) => ({
  type: "assistant",
  model: { providerID: "p", id: "m" },
  content: text === null ? [{ type: "tool", name: "read" }] : [{ type: "text", text }],
  finish,
  tokens: { input, output, reasoning: 0, cache: { read: 7, write: 0 } },
})

test("reply returns the last assistant text, length finish and summed tokens", async () => {
  const { host } = stub({
    context: () => [
      assistant("old run", "stop", 1000, 1000),
      { type: "user" },
      assistant(null, "tool-calls", 10, 2),
      assistant('{"a":1', "length", 20, 5),
    ],
  })
  expect(await host.reply(SID)).toEqual({
    text: '{"a":1',
    finish: "length",
    inputTokens: 30,
    outputTokens: 7,
    cacheReadTokens: 14,
    model: { providerID: "p", id: "m" },
  })
})

test("reply reads the end of a long conversation by page, never the conversation", async () => {
  const history = Array.from({ length: 300 }, (_, index) =>
    index % 2 === 0 ? { type: "user" } : assistant(`old ${index}`, "stop", 1, 1),
  )
  const { host, listCalls } = stub({
    context: () => [...history, { type: "user" }, assistant("final", "stop", 5, 6)],
  })
  const reply = await host.reply(SID)
  expect(reply).toMatchObject({ text: "final", inputTokens: 5, outputTokens: 6 })
  // Before: one session.context of 302 messages. Now: one descending page that ends at the user.
  expect(listCalls).toEqual([{ order: "desc", limit: 50, cursor: undefined }])
})

test("reply is undefined while no assistant text exists", async () => {
  const { host } = stub({ context: () => [{ type: "user" }] })
  expect(await host.reply(SID)).toBeUndefined()
})

test("reply retains completed review text and usage before the native idle marker", async () => {
  const { host } = stub({
    context: () => [
      { type: "user" },
      assistant(null, "tool-calls", 10, 2),
      assistant('{"status":"reviewed"}', "stop", 20, 5),
      { type: "idle", outcome: "succeeded" },
    ],
  })
  expect(await host.reply(SID)).toEqual({
    text: '{"status":"reviewed"}',
    finish: "stop",
    inputTokens: 30,
    outputTokens: 7,
    cacheReadTokens: 14,
    model: { providerID: "p", id: "m" },
  })
})

test("interrupt targets the session", async () => {
  const { host, calls } = stub()
  await host.interrupt(SID)
  expect(calls[0]).toEqual({ method: "interrupt", input: { sessionID: SID } })
})

function stoppingHost() {
  const state = {
    pending: [MID as string, "other-input"],
    active: false,
    taken: MID as string,
    cancelError: false,
    takenDuringCancel: false,
    draining: false,
    stopError: false,
    cutOff: false,
    children: 0,
    childActive: false,
  }
  const cancelled: string[] = []
  const client = {
    session: {
      active: async () => ({
        ...(state.active ? { [SID]: {} } : {}),
        ...(state.childActive ? { [CHILD]: {} } : {}),
      }),
      list: async ({ parentID }: { parentID: string }) => ({
        data:
          parentID === SID
            ? Array.from({ length: state.children }, () => ({
                id: CHILD,
                time: {},
                location: { directory: "/repo" },
              }))
            : [],
        cursor: {},
      }),
      inbox: {
        list: async ({ sessionID }: { sessionID: string }) =>
          sessionID === SID ? state.pending.map((id) => ({ id })) : [],
        cancel: async ({ inboxID }: { inboxID: string }) => {
          cancelled.push(inboxID)
          if (state.takenDuringCancel) {
            state.pending = []
            state.active = true
          }
          if (state.cancelError) throw new Error("Inbox cancellation failed")
          state.pending = state.pending.filter((id) => id !== inboxID)
        },
      },
    },
    message: {
      list: async ({ type }: { type: string }) => ({
        data: type === "user" && state.taken ? [{ id: state.taken, type: "user" }] : [],
        cursor: {},
      }),
    },
  }
  const f = stub(
    {
      get: (input) => ({
        id: (input as { sessionID: string }).sessionID,
        time: {
          updated: at(20),
          ...(state.cutOff && (input as { sessionID: string }).sessionID === SID
            ? { busy: at(10) }
            : {}),
        },
        location: { directory: "/repo" },
      }),
      move: () => {
        state.cutOff = false
      },
      prompt: () => {
        state.cutOff = false
      },
      interrupt: () => {
        if (state.stopError) throw new Error("Native interrupt failed")
        if (!state.draining) state.active = false
      },
    },
    { connected: async (operation) => operation(client as never) },
  )
  return { ...f, state, cancelled }
}

test("stop withdraws the recorded queued input without cancelling another input", async () => {
  const f = stoppingHost()
  expect(await f.host.stop(SID, MID)).toBe(true)
  expect(f.cancelled).toEqual([MID])
  expect(f.state.pending).toEqual(["other-input"])
  expect(f.calls.some((call) => call.method === "interrupt")).toBe(false)
})

test("stop handles a queued input taken during cancellation and waits for native draining", async () => {
  const f = stoppingHost()
  f.state.cancelError = true
  f.state.takenDuringCancel = true
  f.state.draining = true
  expect(await f.host.stop(SID, MID)).toBe(false)
  expect(f.calls.some((call) => call.method === "interrupt")).toBe(true)
  f.state.draining = false
  expect(await f.host.stop(SID, MID)).toBe(true)
})

test("stop exposes failed withdrawal and interrupt rather than claiming settlement", async () => {
  const f = stoppingHost()
  f.state.cancelError = true
  await expect(f.host.stop(SID, MID)).rejects.toThrow("Inbox cancellation failed")
  f.state.cancelError = false
  f.state.active = true
  f.state.stopError = true
  await expect(f.host.stop(SID, MID)).rejects.toThrow("Native interrupt failed")
})

test("stop preserves a later human turn", async () => {
  const f = stoppingHost()
  f.state.active = true
  f.state.taken = "later-human-input"
  expect(await f.host.stop(SID, MID)).toBe(true)
  expect(f.calls.some((call) => call.method === "interrupt")).toBe(false)
})

test("stop drains a cut-off claim through native control without replaying the input", async () => {
  const f = stoppingHost()
  f.state.cutOff = true
  f.state.pending = [MID]
  f.state.taken = ""
  expect(await f.host.stop(SID, MID)).toBe(false)
  expect(f.calls.find((call) => call.method === "move")?.input).toEqual({
    sessionID: SID,
    directory: "/repo",
  })
  expect(f.calls.some((call) => call.method === "prompt")).toBe(false)
  expect(await f.host.stop(SID, MID)).toBe(true)
})

test("stop reconciles a taken input despite old or active foreign children without moving them", async () => {
  const f = stoppingHost()
  f.state.cutOff = true
  f.state.children = 1
  f.state.childActive = true
  expect(await f.host.stop(SID, MID)).toBe(false)
  expect(f.calls.find((call) => call.method === "prompt")?.input).toMatchObject({
    sessionID: SID,
    id: MID,
  })
  expect(f.calls.some((call) => call.method === "move")).toBe(false)
  expect(f.state.childActive).toBe(true)
  expect(await f.host.stop(SID, MID)).toBe(true)
})

test("an untaken cut-off input waits only for current child activity, not child history", async () => {
  const f = stoppingHost()
  f.state.cutOff = true
  f.state.taken = ""
  f.state.children = 1
  f.state.childActive = true
  expect(await f.host.stop(SID, MID)).toBe(false)
  expect(f.calls.some((call) => call.method === "move")).toBe(false)
  f.state.childActive = false
  expect(await f.host.stop(SID, MID)).toBe(false)
  expect(f.calls.some((call) => call.method === "move")).toBe(true)
  expect(await f.host.stop(SID, MID)).toBe(true)
})

test("unknown active input cannot establish cancelled-turn settlement", async () => {
  const f = stoppingHost()
  f.state.taken = ""
  f.state.active = true
  expect(await f.host.stop(SID, MID)).toBe(false)
  expect(f.calls.some((call) => call.method === "interrupt")).toBe(false)
})

test("an authoritatively absent planning child needs no native stop", async () => {
  const f = stub({
    get: () => {
      throw notFound
    },
  })
  expect(await f.host.stop(SID, MID)).toBe(true)
})

test("the planning model is the shared route, else the Implementor's, else none", () => {
  const route = (id: string) => ({
    route: { providerID: id, id: "m" },
    scope: "shared" as const,
    revision: 1,
  })
  expect(planningModel((agent) => (agent === "lazers-planning" ? route("a") : route("b")))).toEqual(
    { providerID: "a", id: "m" },
  )
  expect(planningModel((agent) => (agent === "lazers-implementor" ? route("b") : null))).toEqual({
    providerID: "b",
    id: "m",
  })
  expect(planningModel(() => null)).toBeUndefined()
  expect(planningModel()).toBeUndefined()
})
